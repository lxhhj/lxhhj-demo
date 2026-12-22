import proj4 from 'proj4'
import '../../../../../utils/projection' // Worker 有独立的 proj4 注册表，加载 EPSG:4547 WKT

const projection = proj4('EPSG:4547', 'EPSG:4326')
const a = 6378137
const f = 1 / 298.257223563
const e2 = f * (2 - f)
const radians = Math.PI / 180

self.onmessage = async ({data: url}: MessageEvent<string>) => {
  try {
    const response = await fetch(url)
    if (!response.ok) throw new Error(`网格请求失败: HTTP ${response.status}`)
    const mesh = await response.json()
    const points: number[][] = JSON.parse(mesh.vertices)
    const faces: number[][] = JSON.parse(mesh.triangles)
    if (!Array.isArray(points) || !points.length || !Array.isArray(faces) || !faces.length) {
      throw new Error('网格数据为空或格式错误')
    }
    const vertices = new Float64Array(points.length * 3)
    const triangles = new Uint32Array(faces.length * 3)
    points.forEach(([x, y], i) => {
      const [lon, lat] = projection.forward([x, y])
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) throw new Error(`顶点 ${i} 投影失败`)
      // WGS84 椭球面（高度为 0），等价于 Cartesian3.fromDegrees(lon, lat)。
      const sinLat = Math.sin(lat * radians)
      const n = a / Math.sqrt(1 - e2 * sinLat * sinLat)
      const radius = n * Math.cos(lat * radians)
      vertices[3 * i] = radius * Math.cos(lon * radians)
      vertices[3 * i + 1] = radius * Math.sin(lon * radians)
      vertices[3 * i + 2] = n * (1 - e2) * sinLat
    })
    faces.forEach((face, i) => {
      if (face.length !== 3 || face.some(v => !Number.isInteger(v) || v < 0 || v >= points.length)) {
        throw new Error(`三角形 ${i} 索引无效`)
      }
      triangles.set(face, i * 3)
    })
    self.postMessage({vertices, triangles}, {transfer: [vertices.buffer, triangles.buffer]})
  } catch (error) {
    self.postMessage({error: String(error)})
  }
}
