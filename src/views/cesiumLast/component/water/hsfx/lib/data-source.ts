import { Cartesian3, Ellipsoid } from 'cesium'
import proj4 from 'proj4'

export type FloodData = {
  positions: Float64Array
  z: Float32Array
  triangles: Uint32Array
  lines: Uint32Array
  times: number[]
  ranges: Record<string, number[]>
  /** Vector Velocity 为逐顶点交错的 u、v，其余为逐顶点标量。 */
  frame(name: string, index: number): Promise<Float32Array>
}

const series = ['Depth', 'Water Level', 'Vector Velocity']
const cacheLimit = 8
// CGCS2000 / 3-degree Gauss-Kruger CM 114E (EPSG:4547)
const toDegrees = proj4(
  '+proj=tmerc +lat_0=0 +lon_0=114 +k=1 +x_0=500000 +y_0=0 +ellps=GRS80 +units=m +no_defs',
  'EPSG:4326'
)

function buildMesh(vertices: Float32Array, indices: Uint32Array) {
  const positions = new Float64Array(vertices.length)
  const z = new Float32Array(vertices.length / 3)
  const point = new Cartesian3()
  for (let i = 0; i < vertices.length; i += 3) {
    const [lon, lat] = toDegrees.forward([vertices[i], vertices[i + 1]])
    Cartesian3.fromDegrees(lon, lat, 5, Ellipsoid.WGS84, point)
    positions[i] = point.x
    positions[i + 1] = point.y
    positions[i + 2] = point.z
    z[i / 3] = vertices[i + 2]
  }

  const triangles = new Uint32Array(indices.length / 4 * 6)
  const lines = new Uint32Array(indices.length * 2)
  let t = 0
  let l = 0
  for (let i = 0; i < indices.length; i += 4) {
    const a = indices[i], b = indices[i + 1], c = indices[i + 2], d = indices[i + 3]
    if (Math.max(a, b, c, d) >= z.length) throw new Error(`洪水网格索引越界：${i / 4}`)
    // 两套模型均为顺时针四边形，反转绕序使正面朝上，线框不画对角线。
    if (a !== b && b !== c && c !== a) {
      triangles[t++] = a
      triangles[t++] = c
      triangles[t++] = b
    }
    if (a !== c && c !== d && d !== a) {
      triangles[t++] = a
      triangles[t++] = d
      triangles[t++] = c
    }
    for (let j = 0; j < 4; j++) {
      const start = indices[i + j], end = indices[i + (j + 1) % 4]
      if (start === end) continue
      lines[l++] = start
      lines[l++] = end
    }
  }
  return { positions, z, triangles: triangles.subarray(0, t), lines: lines.subarray(0, l) }
}

export async function loadFlood(scene: string, signal: AbortSignal): Promise<FloodData> {
  if (scene !== 'lh' && scene !== 'bgh') throw new RangeError(`未知洪水场景：${scene}`)
  const root = `${import.meta.env.VITE_APP_MODELDATA}/hsfx/${scene}/p_10/`
  async function request(path: string) {
    const response = await fetch(root + path, { signal })
    if (!response.ok) throw new Error(`洪水数据加载失败：${scene}/${path} (${response.status})`)
    return response
  }
  const [meta, vertices, indices, fields] = await Promise.all([
    request('meta.json').then(r => r.json()),
    request('vertices').then(r => r.arrayBuffer()),
    request('indices').then(r => r.arrayBuffer()),
    Promise.all(series.map(async name => {
      const response = await request(`${encodeURIComponent(name)}/meta.json`)
      return response.json() as Promise<{ times: number[]; valueRange: number[] }>
    }))
  ])
  signal.throwIfAborted()
  if (meta.primitiveType !== 'quad' || meta.verticesFormat !== 'xyz' ||
      vertices.byteLength !== meta.pointCount * 12 || indices.byteLength !== meta.meshCount * 16) {
    throw new Error(`洪水网格格式或长度异常：${scene}`)
  }
  const hours = fields[0].times
  const ranges: Record<string, number[]> = { Z: [meta.extent.zmin, meta.extent.zmax] }
  fields.forEach((field, i) => {
    if (!hours.length || field.times.length !== hours.length || field.times.some((h, j) => h !== hours[j])) {
      throw new Error(`洪水数据时间轴异常：${series[i]}`)
    }
    ranges[series[i]] = field.valueRange
  })
  // 服务端用单精度小时记录五分钟步长，消除换算后的亚秒误差。
  const times = hours.map(h => Math.round((h - hours[0]) * 3600))
  const mesh = buildMesh(new Float32Array(vertices), new Uint32Array(indices))
  const cache = new Map<string, Promise<Float32Array>>()
  const inFlight = new Map<string, Promise<Float32Array>>()
  signal.addEventListener('abort', () => {
    inFlight.clear()
    cache.clear()
  }, { once: true })

  async function frame(name: string, index: number) {
    signal.throwIfAborted()
    if (name === 'Z') return mesh.z
    if (!series.includes(name) || !Number.isInteger(index) || index < 0 || index >= times.length) {
      throw new RangeError(`无效洪水数据帧：${name}/${index}`)
    }
    const key = `${encodeURIComponent(name)}/${index}`
    const hit = cache.get(key)
    if (hit) {
      cache.delete(key)
      cache.set(key, hit)
      return hit
    }
    const running = inFlight.get(key)
    if (running) return running
    const pending = request(key).then(r => r.arrayBuffer()).then(buffer => {
      const count = mesh.z.length * (name === 'Vector Velocity' ? 2 : 1)
      if (buffer.byteLength !== count * 4) throw new Error(`洪水数据帧长度异常：${key}`)
      return new Float32Array(buffer)
    })
    inFlight.set(key, pending)
    try {
      const values = await pending
      signal.throwIfAborted()
      cache.set(key, pending)
      if (cache.size > cacheLimit) cache.delete(cache.keys().next().value!)
      return values
    } finally {
      inFlight.delete(key)
    }
  }
  return { ...mesh, times, ranges, frame }
}
