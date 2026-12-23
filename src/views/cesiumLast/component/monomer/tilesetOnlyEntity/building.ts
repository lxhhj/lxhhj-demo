import * as C from 'cesium'

export const modelUrl = 'https://das-future-map-1301434080.cos.ap-nanjing.myqcloud.com/%E6%B6%88%E9%98%B2%E6%BC%94%E7%BB%83/3dtile/tileset.json'

// 原示例的建筑轮廓。高度为椭球高，分层参数是演示值，不是模型自带的楼层 ID。
const outline = [
  [114.393023, 30.392330], [114.393113, 30.391984], [114.393573, 30.392082],
  [114.393588, 30.392045], [114.393712, 30.392070], [114.393623, 30.392423]
]
const origin = C.Cartesian3.fromDegrees(114.39336, 30.39219)
const localToWorld = C.Transforms.eastNorthUpToFixedFrame(origin)
export const worldToLocal = C.Matrix4.inverseTransformation(localToWorld, new C.Matrix4())
const footprint = outline.map(([lon, lat]) => {
  const p = C.Matrix4.multiplyByPoint(worldToLocal, C.Cartesian3.fromDegrees(lon, lat), new C.Cartesian3())
  return new C.Cartesian2(p.x, p.y)
})

export function worldPoint(x: number, y: number, z: number) {
  return C.Matrix4.multiplyByPoint(localToWorld, new C.Cartesian3(x, y, z), new C.Cartesian3())
}

// 轮廓按逆时针排列。相邻外法线的角平分线给出等距外扩的交点，保留入口凹角。
function paddedRing(metres: number) {
  const normals = footprint.map((p, i) => {
    const q = footprint[(i + 1) % footprint.length]
    return C.Cartesian2.normalize(new C.Cartesian2(q.y - p.y, p.x - q.x), new C.Cartesian2())
  })
  return footprint.map((p, i) => {
    const a = normals[(i + normals.length - 1) % normals.length], b = normals[i]
    const k = metres / (1 + C.Cartesian2.dot(a, b))
    return new C.Cartesian2(p.x + (a.x + b.x) * k, p.y + (a.y + b.y) * k)
  })
}

export function makeBuilding(base: number, height: number, count: number, padding: number) {
  const ring = paddedRing(padding)
  const hierarchy = new C.PolygonHierarchy(ring.map(p => worldPoint(p.x, p.y, 0)))
  const floors = Array.from({length: count}, (_, index) => ({
    id: index + 1, bottom: base + index * height, top: base + (index + 1) * height
  }))
  const roof = base + count * height
  const center = worldPoint(0, 0, (base + roof) / 2)
  const bounds = C.BoundingSphere.fromPoints(ring.flatMap(p => [worldPoint(p.x, p.y, base), worldPoint(p.x, p.y, roof)]))
  function floorAt(point: C.Cartesian3) {
    const {x, y, z} = C.Matrix4.multiplyByPoint(worldToLocal, point, new C.Cartesian3())
    if (z < base || z > roof) return 0
    let inside = false
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const a = ring[i], b = ring[j]
      if ((a.y > y) !== (b.y > y) && x < (b.x - a.x) * (y - a.y) / (b.y - a.y) + a.x) inside = !inside
    }
    return inside ? Math.min(count, 1 + Math.floor((z - base) / height)) : 0
  }
  return {ring, hierarchy, floors, center, bounds, floorAt, base, height, roof}
}

export type Building = ReturnType<typeof makeBuilding>
export type Floor = Building['floors'][number]
