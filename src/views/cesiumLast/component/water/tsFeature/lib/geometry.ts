import * as C from 'cesium'
import earcut from 'earcut'
import type {Feature, Source} from './feature-data'

// 在研究区局部坐标系中保留浮点精度。每个顶点携带原始要素下标和拾取色。
export const modelMatrix = C.Transforms.eastNorthUpToFixedFrame(C.Cartesian3.fromDegrees(115.994105, 29.666986))
const inverse = C.Matrix4.inverseTransformation(modelMatrix, new C.Matrix4())
function local([lon, lat]: number[]) {
  return C.Matrix4.multiplyByPoint(inverse, C.Cartesian3.fromDegrees(lon, lat, 2), new C.Cartesian3())
}
function valid(p: number[]) {
  return p && Number.isFinite(p[0]) && Number.isFinite(p[1]) && Math.abs(p[1]) <= 90
}

export function buildGeometry(features: Feature[], key: Source, pickColor: (id: number) => C.Color) {
  const vertices: number[] = [], indices: number[] = []
  const stride = 13
  features.forEach((feature, id) => {
    const g = feature?.geometry
    if (!g) return
    const color = pickColor(id)
    function vertex(p: C.Cartesian3, end = p, x = 0, y = 0) {
      vertices.push(p.x, p.y, p.z, end.x, end.y, end.z, x, y, id, color.red, color.green, color.blue, color.alpha)
    }
    function quad(a: C.Cartesian3, b: C.Cartesian3) {
      const n = vertices.length / stride
      vertex(a, b, -1, -1); vertex(a, b, 1, -1)
      vertex(a, b, 1, 1); vertex(a, b, -1, 1)
      indices.push(n, n+1, n+2, n, n+2, n+3)
    }
    if (key === 'node' && g.type === 'Point' && valid(g.coordinates)) {
      const p = local(g.coordinates)
      quad(p, p)
    } else if (key === 'link' && g.type === 'LineString') {
      const line = g.coordinates
      for (let j = 1; j < line.length; j++) {
        if (valid(line[j-1]) && valid(line[j])) quad(local(line[j-1]), local(line[j]))
      }
    } else if (key === 'section' && g.type === 'Polygon') {
      const xy: number[] = [], holes: number[] = []
      const base = vertices.length / stride
      for (const ring of g.coordinates) {
        if (ring.length < 3 || !ring.every(valid)) return
        if (xy.length) holes.push(xy.length / 2)
        for (const coord of ring) {
          const p = local(coord)
          xy.push(p.x, p.y)
          vertex(p)
        }
      }
      for (const i of earcut(xy, holes)) indices.push(base + i)
    }
  })
  if (!indices.length) throw new Error('没有可绘制的几何要素')
  return {vertices: new Float32Array(vertices), indices: new Uint32Array(indices), stride}
}
