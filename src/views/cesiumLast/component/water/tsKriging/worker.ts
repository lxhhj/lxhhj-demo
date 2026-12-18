import type { Grid } from './grid'
import { predict, train } from '../weatherSample/kriging-webgl/kriging'
import { generate_WEBGL, getGenerateCtx } from '../weatherSample/kriging-webgl/webgl/generate'

type Request = { id: number; grid: Grid; values: number[] }
let gpuAvailable = typeof OffscreenCanvas !== 'undefined'

async function interpolate({ grid, values: raw }: Request) {
  const { width, height, llCorner, cellSize, stations } = grid
  if (raw.length !== stations.x.length) throw new Error('站点数值长度不匹配')
  // 缺测不是零值，训练时同步剔除该时次的坐标和数值。
  const valid = (_: number, i: number) => Number.isFinite(raw[i])
  const values = raw.filter(valid)
  if (values.length < 3) throw new Error('此时次有效站点不足')
  const count = width * height
  if (values.every(v => v === values[0])) return new Float32Array(count).fill(values[0])

  const variogram = train(values, stations.x.filter(valid), stations.y.filter(valid), 'exponential', 0, 100)
  // gl_FragCoord 与 CPU 均以西南角为原点，在像元中心取样，不翻转 readPixels。
  const sample = (i: number) => predict(
    llCorner[0] + (i % width + 0.5) * cellSize,
    llCorner[1] + (Math.floor(i / width) + 0.5) * cellSize,
    variogram,
  )
  if (gpuAvailable) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      // 共享生成器队列不能传播同步异常，预检浮点附件，并防止队列挂起。
      getGenerateCtx().createBufferRT(width, height)
      const result = await Promise.race([
        generate_WEBGL({ variogram, llCorner, cellSize, gridSize: [width, height], outputFormat: 'value-buffer' }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('GPU 超时')), 3000) }),
      ])
      // 浮点读回失败时某些驱动只返回零，不抛异常。
      const probes = [0, width - 1, Math.floor(height / 2) * width + Math.floor(width / 2), count - width, count - 1]
      if (result.length === count && result.every(Number.isFinite) && probes.every(i => Math.abs(result[i] - sample(i)) < 0.001)) {
        return result
      }
    } catch {
      // 无 WebGL、缺少浮点扩展或着色器编译失败时，沿用同一个变异函数。
    } finally {
      clearTimeout(timer)
    }
    gpuAvailable = false
  }
  const result = new Float32Array(count)
  for (let i = 0; i < count; i++) result[i] = sample(i)
  return result
}

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  const { id } = data
  try {
    const output = await interpolate(data)
    if (!output.every(Number.isFinite)) throw new Error('插值结果存在非有限值')
    self.postMessage({ id, values: output }, { transfer: [output.buffer] })
  } catch (error) {
    self.postMessage({ id, error: error instanceof Error ? error.message : String(error) })
  }
}
