import { Cartesian3, Cartographic, Ellipsoid } from 'cesium'
import type { FloodData } from './data-source'

function textureSize(count: number) {
  const width = Math.min(1024, count)
  return { width, height: Math.ceil(count / width) }
}

function project(positions: Float64Array) {
  const uv = new Float32Array(positions.length / 3 * 2)
  const point = new Cartesian3(), geo = new Cartographic()
  let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity
  let lon0 = 0, lat0 = 0
  for (let i = 0, k = 0; i < positions.length; i += 3) {
    Cartesian3.fromElements(positions[i], positions[i + 1], positions[i + 2], point)
    Cartographic.fromCartesian(point, Ellipsoid.WGS84, geo)
    const { longitude: lon, latitude: lat } = geo
    west = Math.min(west, lon)
    east = Math.max(east, lon)
    south = Math.min(south, lat)
    north = Math.max(north, lat)
    // 暂存相对弧度，避免直接存单精度经度丢失局部精度。
    if (!i) { lon0 = lon; lat0 = lat }
    uv[k++] = lon - lon0
    uv[k++] = lat - lat0
  }
  const dx = east - west, dy = north - south
  if (!(dx > 0 && dy > 0)) throw new Error('洪水网格经纬度范围无效')
  for (let i = 0; i < uv.length; i += 2) {
    uv[i] = Math.max(0, Math.min(1, (uv[i] + (lon0 - west)) / dx))
    uv[i + 1] = Math.max(0, Math.min(1, (uv[i + 1] + (lat0 - south)) / dy))
  }
  const deg = 180 / Math.PI
  const bbox = { west: west * deg, south: south * deg, east: east * deg, north: north * deg }
  // 按场景中心纬度估算米制长宽。目标 5m，限制 lookup 在约 32 MiB 内。
  const radius = Ellipsoid.WGS84.maximumRadius
  const w = dx * radius * Math.cos((south + north) / 2), h = dy * radius
  const cell = Math.max(5, Math.sqrt(w * h / (2048 * 1024)), w / 2048, h / 2048)
  const grid = { width: Math.ceil(w / cell), height: Math.ceil(h / cell) }
  return { uv, bbox, grid }
}

function rasterize(uv: Float32Array, triangles: Uint32Array, triVerts: Float32Array, width: number, height: number) {
  const lookup = new Float32Array(width * height * 4)
  for (let i = 0; i < lookup.length; i += 4) lookup[i] = -1
  // 与 shader 的 floor(uv * size) 对齐：南起逐行，在格心求重心权重。
  for (let i = 0, t = 0; i < triangles.length; i += 3, t++) {
    const a = triangles[i], b = triangles[i + 1], c = triangles[i + 2]
    triVerts[4 * t] = a
    triVerts[4 * t + 1] = b
    triVerts[4 * t + 2] = c
    const ax = uv[2 * a] * width, ay = uv[2 * a + 1] * height
    const bx = uv[2 * b] * width, by = uv[2 * b + 1] * height
    const cx = uv[2 * c] * width, cy = uv[2 * c + 1] * height
    const x0 = Math.ceil(Math.min(ax, bx, cx) - 0.5), x1 = Math.floor(Math.max(ax, bx, cx) - 0.5)
    const y0 = Math.ceil(Math.min(ay, by, cy) - 0.5), y1 = Math.floor(Math.max(ay, by, cy) - 0.5)
    const ux = bx - ax, uy = by - ay, vx = cx - ax, vy = cy - ay
    const det = ux * vy - uy * vx
    if (!det || x0 > x1 || y0 > y1) continue
    const inv = 1 / det
    for (let y = y0; y <= y1; y++) {
      const dy = y + 0.5 - ay
      for (let x = x0; x <= x1; x++) {
        const dx = x + 0.5 - ax
        const wb = (dx * vy - dy * vx) * inv, wc = (dy * ux - dx * uy) * inv
        const wa = 1 - wb - wc
        if (Math.min(wa, wb, wc) < -1e-8) continue
        const k = (y * width + x) * 4
        lookup[k] = t
        lookup[k + 1] = wa
        lookup[k + 2] = wb
        lookup[k + 3] = wc
      }
    }
  }
  return lookup
}

function velocityFrames(size: number) {
  function slot() {
    const rgba = new Float32Array(size * 4)
    for (let i = 1; i < rgba.length; i += 4) rgba[i] = -9999
    return { raw: undefined as Float32Array | undefined, id: -1, rgba }
  }
  let left = slot(), right = slot(), serial = 0
  function pack(target: ReturnType<typeof slot>, raw: Float32Array) {
    if (target.raw === raw) return
    const out = target.rgba
    // sampleVel 和箭头均读 G 判湿、BA 取速度；干点速度清零，避免 NaN 参与插值。
    for (let i = 0, k = 0; i < raw.length; i += 2, k += 4) {
      const u = raw[i], v = raw[i + 1]
      const wet = Math.abs(u) < 9000 && Math.abs(v) < 9000 && (u !== 0 || v !== 0)
      out[k + 1] = wet ? 1 : -9999
      out[k + 2] = wet ? u : 0
      out[k + 3] = wet ? v : 0
    }
    target.raw = raw
    target.id = ++serial
  }
  let same = false
  function update(a: Float32Array, b: Float32Array, blend: number): number {
    // 保留前进/回退时共享的帧。setTime 按帧号而非缓冲区地址决定是否上传。
    if (right.raw === a || left.raw === b && a !== b) [left, right] = [right, left]
    pack(left, a)
    same = a === b
    if (!same) pack(right, b)
    return Math.max(0, Math.min(1, blend))
  }
  const frames = {
    locateTime(t: number) { return { i: left.id, j: same ? left.id : right.id, blend: t } },
    packed(i: number) { return i === left.id ? left.rgba : right.rgba }
  }
  return { frames, update }
}

export function buildParticleData(data: FloodData) {
  const { positions, triangles, ranges } = data
  const { uv, bbox, grid } = project(positions)
  const count = uv.length / 2, triangleCount = triangles.length / 3
  const vertexTex = textureSize(count), triTex = textureSize(triangleCount)
  const meta = { triangleCount, vertexTex, triTex, bbox, grid, ranges: { Z: { min: ranges.Z[0] } } }
  const triVerts = new Float32Array(triTex.width * triTex.height * 4)
  const lookup = rasterize(uv, triangles, triVerts, grid.width, grid.height)
  // 场景按需加载速度，不预读全时序。限制视口变化时引擎扫描的候选种子数。
  const limit = Math.min(count, 65536)
  const ids = new Uint32Array(limit), seeds = new Float32Array(limit * 2)
  let n = 0
  for (let i = 0; i < limit; i++) {
    const id = Math.floor(i * count / limit)
    const u = uv[2 * id], v = uv[2 * id + 1]
    const x = Math.min(grid.width - 1, Math.floor(u * grid.width))
    const y = Math.min(grid.height - 1, Math.floor(v * grid.height))
    if (lookup[4 * (y * grid.width + x)] < 0) continue
    ids[n] = id
    seeds[2 * n] = u
    seeds[2 * n + 1] = v
    n++
  }
  const seedIds = ids.subarray(0, n), seedUV = seeds.subarray(0, 2 * n)
  const { frames, update } = velocityFrames(vertexTex.width * vertexTex.height)
  return { meta, frames, lookup, triVerts, seedUV, seedIds, uv, update }
}
