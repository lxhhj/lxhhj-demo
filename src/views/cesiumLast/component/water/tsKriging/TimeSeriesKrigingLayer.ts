import * as Cesium from 'cesium'
import { breaks, stops, type Dataset, dataGetter } from './data'

type Options = {
  split: number
  simulate: boolean
  clip: boolean
  sampling: 'linear' | 'nearest'
  palette: 'class-break' | 'gradient'
  truncHead: boolean
  truncTail: boolean
}
type Grid = ReturnType<Dataset['gridFor']>
type Frame = { image: HTMLCanvasElement, range: Cesium.Cartesian2 }

function canvas(width: number, height: number) {
  const image = document.createElement('canvas')
  image.width = width
  image.height = height
  return image
}

// RG 两个通道保存 16 位标量，线性解码与硬件双线性采样可交换顺序。
function encode(values: Float32Array, { width, height }: Grid): Frame {
  if (values.length !== width * height) throw new Error('插值网格尺寸不匹配')
  let min = Infinity, max = -Infinity
  for (const v of values) {
    min = Math.min(min, v)
    max = Math.max(max, v)
  }
  if (!Number.isFinite(max - min)) throw new Error('插值结果包含无效数值')
  const image = canvas(width, height)
  const ctx = image.getContext('2d')!
  const pixels = ctx.createImageData(width, height)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const v = values[y * width + x]
      const n = Math.round((v - min) * 65535 / (max - min || 1))
      const offset = ((height - 1 - y) * width + x) * 4
      pixels.data[offset] = n >> 8
      pixels.data[offset + 1] = n & 255
      pixels.data[offset + 3] = 255
    }
  }
  ctx.putImageData(pixels, 0, 0)
  return { image, range: new Cesium.Cartesian2(min, max - min) }
}

function maskFor({ west, east, north, south }: Grid, rings: number[][][]) {
  const image = canvas(2048, 2048)
  const ctx = image.getContext('2d')!
  for (const ring of rings) {
    ring.forEach(([lon, lat], i) => {
      const x = image.width * (lon - west) / (east - west)
      const y = image.height * (north - lat) / (north - south)
      if (i === 0) ctx.moveTo(x, y)
      else ctx.lineTo(x, y)
    })
    ctx.closePath()
  }
  ctx.fill('evenodd')
  return image
}

const num = (n: number) => n.toFixed(8)
function rgba(css: string) {
  const c = Cesium.Color.fromCssColorString(css)
  return `vec4(${[c.red, c.green, c.blue, c.alpha].map(num).join(',')})`
}

// 色带节点来自数据配置；仅切换 uniform，不因调整样式重新训练。
const source = `
vec4 mapValue(float v) {
  if (useGradient) {
    v /= 11.0;
    if ((cutLow && v <= 0.0) || (cutHigh && v > 1.0)) return vec4(0.0);
    ${stops.slice(1).map((s, i) => `if (v <= ${num(s.value)}) return mix(${rgba(stops[i].color)}, ${rgba(s.color)}, clamp((v - ${num(stops[i].value)}) / ${num(s.value - stops[i].value)}, 0.0, 1.0));`).join('\n')}
    return ${rgba(stops[stops.length - 1].color)};
  }
  if (cutLow && v <= ${num(breaks[0].min)}) return vec4(0.0);
  ${breaks.map(b => `if (v <= ${num(b.max)}) return ${rgba(b.color)};`).join('\n')}
  return cutHigh ? vec4(0.0) : ${rgba(breaks[breaks.length - 1].color)};
}
float scalarAt(sampler2D tex, vec2 uv, vec2 limits) {
  return limits.x + limits.y * dot(texture(tex, uv).rg, vec2(256.0, 1.0) / 257.0);
}
czm_material czm_getMaterial(czm_materialInput inputData) {
  czm_material m = czm_getDefaultMaterial(inputData);
  vec2 uv = inputData.st;
  float coverage = useClip ? texture(boundaryMask, uv).a : 1.0;
  float lat = mix(latitudes.x, latitudes.y, uv.y);
  uv.y = (log(tan(0.7853981634 + lat * 0.5)) - mercatorY.x) / mercatorY.y;
  if (useNearest) uv = (floor(uv * dimensions) + 0.5) / dimensions;
  float v = mix(scalarAt(frameA, uv, rangeA), scalarAt(frameB, uv, rangeB), fraction);
  vec4 c = mapValue(v);
  m.diffuse = c.rgb;
  m.alpha = c.a * coverage;
  return m;
}`

function createMaterial(grid: Grid) {
  const south = Cesium.Math.toRadians(grid.south), north = Cesium.Math.toRadians(grid.north)
  const y = (lat: number) => Math.log(Math.tan(Math.PI / 4 + lat / 2))
  return new Cesium.Material({
    fabric: {
      type: 'TimeSeriesKriging', source,
      uniforms: {
        frameA: Cesium.Material.DefaultImageId, frameB: Cesium.Material.DefaultImageId,
        boundaryMask: Cesium.Material.DefaultImageId,
        rangeA: new Cesium.Cartesian2(), rangeB: new Cesium.Cartesian2(), fraction: 0,
        latitudes: new Cesium.Cartesian2(south, north), mercatorY: new Cesium.Cartesian2(y(south), y(north) - y(south)),
        dimensions: new Cesium.Cartesian2(grid.width, grid.height),
        useGradient: false, useClip: true, useNearest: false, cutLow: false, cutHigh: false
      }
    }, translucent: true
  })
}

export class TimeSeriesKrigingLayer {
  private options?: Options
  private time: number
  private grid!: Grid
  private material?: Cesium.Material
  private primitive?: Cesium.GroundPrimitive
  private worker?: Worker
  private sequence = 0
  private pair?: { a: number; b: number; ratio: number; update?: () => void }
  private inFlight = new Map<string, Promise<Frame>>()
  private frames = new Map<string, Promise<Frame>>()
  private pending = new Map<number, { resolve: (frame: Frame) => void, reject: (error: Error) => void }>()
  private id = 0

  constructor(private viewer: Cesium.Viewer, private dataset: Dataset, private onValues: (values: number[]) => void,
              private onError: (message: string) => void) { this.time = dataset.times[0] }

  configure(options: Options) {
    const old = this.options
    this.options = { ...options }
    if (old?.split !== options.split || old.simulate !== options.simulate) this.clearJobs()
    if (old?.split !== options.split) {
      this.removeSurface()
      this.grid = this.dataset.gridFor(options.split)
      this.material = createMaterial(this.grid)
      this.material.uniforms.boundaryMask = maskFor(this.grid, this.dataset.rings)
    }
    Object.assign(this.material!.uniforms, {
      useClip: options.clip, useNearest: options.sampling === 'nearest',
      useGradient: options.palette === 'gradient', cutLow: options.truncHead, cutHigh: options.truncTail
    })
    this.setTime(this.time)
  }

  private frame(values: number[]) {
    const key = values.join(',')
    const cached = this.frames.get(key)
    if (cached) {
      this.frames.delete(key)
      this.frames.set(key, cached)
      return cached
    }
    const running = this.inFlight.get(key)
    if (running) return running
    if (!this.worker) {
      this.worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
      this.worker.onmessage = ({ data }) => {
        const job = this.pending.get(data.id)
        if (!job) return
        this.pending.delete(data.id)
        try {
          if (data.error) throw new Error(data.error)
          job.resolve(encode(data.values, this.grid))
        } catch (error) { job.reject(error as Error) }
      }
      const worker = this.worker
      worker.onerror = e => {
        if (this.worker === worker) this.clearJobs(new Error(e.message || '插值线程启动失败'))
      }
    }
    const id = ++this.id
    const result = new Promise<Frame>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.worker!.postMessage({ id, grid: this.grid, values })
    })
    this.inFlight.set(key, result)
    result.then(() => {
      if (this.inFlight.get(key) !== result) return
      this.inFlight.delete(key)
      this.frames.set(key, result)
      if (this.frames.size > 6) this.frames.delete(this.frames.keys().next().value!)
    }, () => {
      this.pending.delete(id)
      if (this.inFlight.get(key) === result) this.inFlight.delete(key)
    })
    return result
  }

  async setTime(timestamp: number) {
    this.time = timestamp
    if (!this.options) return
    const { simulate } = this.options
    const { times } = this.dataset
    const end = times.findIndex(t => t >= timestamp)
    const b = end < 0 ? times.length - 1 : end
    const a = times[b] > timestamp && b > 0 ? b - 1 : b
    const ratio = a === b ? 0 : (timestamp - times[a]) / (times[b] - times[a])
    if (this.pair?.a === a && this.pair.b === b) {
      this.pair.ratio = ratio
      this.pair.update?.()
      return
    }
    const request = ++this.sequence
    const pair: NonNullable<typeof this.pair> = { a, b, ratio }
    this.pair = pair
    try {
      const left = dataGetter(this.dataset, a, simulate)
      const right = a === b ? left : dataGetter(this.dataset, b, simulate)
      const [first, last] = await Promise.all([this.frame(left), this.frame(right)])
      if (request !== this.sequence) return
      const material = this.material!
      Object.assign(material.uniforms, {
        frameA: first.image, frameB: last.image, rangeA: first.range, rangeB: last.range
      })
      if (!this.primitive) {
        const { west, south, east, north } = this.grid
        this.primitive = this.viewer.scene.groundPrimitives.add(new Cesium.GroundPrimitive({
          geometryInstances: new Cesium.GeometryInstance({
            geometry: new Cesium.RectangleGeometry({ rectangle: Cesium.Rectangle.fromDegrees(west, south, east, north) })
          }),
          appearance: new Cesium.MaterialAppearance({ material, flat: true, translucent: true }),
          classificationType: Cesium.ClassificationType.TERRAIN, allowPicking: false
        }))
      }
      pair.update = () => {
        material.uniforms.fraction = pair.ratio
        this.onValues(left.map((v, i) => v + (right[i] - v) * pair.ratio))
        this.viewer.scene.requestRender()
      }
      pair.update()
    } catch (error) {
      if (request !== this.sequence) return
      this.pair = undefined
      this.onError(String(error))
    }
  }

  private clearJobs(error = new Error('已取消插值')) {
    this.worker?.terminate()
    this.worker = undefined
    for (const job of this.pending.values()) job.reject(error)
    this.pending.clear()
    this.pair = undefined
    this.inFlight.clear()
    this.frames.clear()
  }

  private removeSurface() {
    if (this.primitive && !this.viewer.isDestroyed()) this.viewer.scene.groundPrimitives.remove(this.primitive)
    this.primitive = undefined
    if (this.material && !this.material.isDestroyed()) this.material.destroy()
    this.material = undefined
  }

  destroy() {
    this.sequence++
    this.options = undefined
    this.clearJobs()
    this.removeSurface()
  }
}
