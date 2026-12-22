export const sources = {
  node: {label: '节点', prefix: '001_nd_', series: ['COD', 'Depth', 'flooding', 'head', 'lateral_inflow', 'TN', 'total_inflow', 'TP', 'volume']},
  link: {label: '管线', prefix: '001_lk_', series: ['capacity', 'COD', 'depth', 'flow', 'TN', 'TP', 'velocitt', 'volume']},
  section: {label: '分区', prefix: '001_sc_', series: ['COD', 'infiltration', 'runoff', 'TN', 'TP']}
}
export type Source = keyof typeof sources
export type Feature = {
  properties?: {Name?: string; OBJECTID?: number}
  geometry: {type: 'Point'; coordinates: number[]} | {type: 'LineString'; coordinates: number[][]} | {type: 'Polygon'; coordinates: number[][][]} | null
}
export const frames = 288
export const hour = 3600000
export const start = new Date(2022, 1, 2, 8).getTime()
export const range = {start, end: start + (frames - 1) * hour}
export const colors = ['#ffc300', '#ff5a1f', '#ff083b', '#ff0080', '#b400c9', '#2a00fc']

export function decode(buffer: ArrayBuffer, count: number, source: Source) {
  const stride = buffer.byteLength / (4 * frames)
  if (!Number.isSafeInteger(count) || count <= 0 || !Number.isInteger(stride) || stride <= 0) {
    throw new Error(`${source} BIN 长度异常：${buffer.byteLength} 字节不能匹配 ${frames} 帧正整数列与 ${count} 个要素`)
  }
  // 当前节点服务的模型列数多于地图点数，不能用地图点数作为帧跨度。
  const legacyNodes = source === 'node' && count === 6555 && stride === 6665
  if (stride !== count && !legacyNodes) {
    throw new Error(`${source} BIN 列数异常：每帧 ${stride} 列，${count} 个要素，预期 ${frames} 帧，收到 ${buffer.byteLength} 字节`)
  }
  const values = new Float32Array(buffer)
  let max = 0
  for (let t = 0; t < frames; t++) {
    for (let i = 0; i < count; i++) {
      const v = values[t * stride + i]
      if (Number.isFinite(v)) max = Math.max(max, v)
    }
  }
  return {stride, values, max, legacyNodes}
}
export type Series = ReturnType<typeof decode>

export function frameAt(time: number) {
  const position = Math.max(0, Math.min(frames - 1, (time - start) / hour))
  const a = Math.floor(position)
  return {a, b: Math.min(a + 1, frames - 1), fraction: position - a}
}

export function createLoader(root: string) {
  const cache = new Map<Source, Feature[]>()
  async function request(path: string, signal: AbortSignal) {
    const response = await fetch(`${root}/timing-graphic/${path}`, {signal})
    if (!response.ok) throw new Error(`${path} 加载失败 (${response.status})`)
    return response
  }
  return async (key: Source, metric: string, signal: AbortSignal) => {
    let features = cache.get(key)
    if (!features) {
      const json = await (await request(`${key}.json`, signal)).json()
      if (!Array.isArray(json.features)) throw new Error('几何数据格式错误')
      features = json.features as Feature[]
      validateMapping(features, key)
      cache.set(key, features)
    }
    const response = await request(`${key}/${sources[key].prefix}${metric}.bin`, signal)
    return {features, data: decode(await response.arrayBuffer(), features.length, key)}
  }
}

// 只能核对位置映射的结构，不用属性值推算列号。空几何仍占原列。
function validateMapping(features: Feature[], key: Source) {
  const expected = {node: 'Point', link: 'LineString', section: 'Polygon'}[key]
  const ids = new Set<number>()
  if (!features.length) throw new Error(`${key} 要素为空`)
  for (const [index, feature] of features.entries()) {
    if (!feature || (feature.geometry !== null && feature.geometry?.type !== expected)) {
      throw new Error(`${key} 第 ${index + 1} 列的几何类型应为 ${expected} 或 null`)
    }
    const id = feature.properties?.OBJECTID
    if (id == null) continue
    if (!Number.isSafeInteger(id) || ids.has(id)) {
      throw new Error(`${key} 第 ${index + 1} 列 OBJECTID 无效或重复：${id}`)
    }
    ids.add(id)
  }
}
