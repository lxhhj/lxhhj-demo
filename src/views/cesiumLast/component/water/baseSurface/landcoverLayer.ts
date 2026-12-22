import * as C from 'cesium'
import {VectorTile} from '@mapbox/vector-tile'
import {PbfReader} from 'pbf'
import {gunzipSync} from 'fflate'
import {FileSource, PMTiles, type Header} from 'pmtiles'
import pmtilesUrl from './ALL.pmtiles?url'

// 下垫面分类: 与 ALL.pmtiles 中要素的 class_id 一一对应, 图例与渲染颜色共用此表
// 排序遵循三调一级地类顺序: 雨水系统优先展示水域, 后续按 耕地 → 林地 → 草地 → 建设用地 → 交通运输用地 → 其他土地
export const LANDCOVER_CLASSES = [
  {value: 7, label: "水体", color: "#00C5FF"},
  {value: 8, label: "农业用地", color: "#FFFF00"},
  {value: 4, label: "乔木或林地", color: "#38A800"},
  {value: 5, label: "草地及低矮植被", color: "#A3FF73"},
  {value: 1, label: "建筑物", color: "#FF7F7F"},
  {value: 2, label: "道路", color: "#000000"},
  {value: 6, label: "裸地或施工地", color: "#E6C280"},
  {value: 3, label: "其他硬化面", color: "#CCCCCC"},
  {value: 9, label: "背景/无法判断", color: "#9C9C9C"},
]

const CLASS_COLORS: Record<number, string> = {}
LANDCOVER_CLASSES.forEach((item) => {
  CLASS_COLORS[item.value] = item.color
})

const TILE_SIZE = 256
const MVT_LAYER_NAME = "all"
const MVT_GEOMETRY_POLYGON = 3

async function openArchive(signal: AbortSignal) {
  const response = await fetch(pmtilesUrl, {headers: {Range: 'bytes=0-1'}, signal})
  if (!response.ok) throw new Error(`下垫面数据请求失败：HTTP ${response.status}`)
  // 静态服务忽略 Range 时直接复用本次完整响应，不再下载第二次。
  const source = response.status === 206 ? pmtilesUrl : new FileSource(new File([await response.blob()], 'ALL.pmtiles'))
  // 在 PMTiles 解码阶段判断 gzip，避免声明压缩但实际未压缩的瓦片提前报错。
  return new PMTiles(source, undefined, async data => {
    const bytes = new Uint8Array(data)
    return bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes).buffer as ArrayBuffer : data
  })
}

export class LandcoverProvider {
  readonly tilingScheme = new C.WebMercatorTilingScheme()
  readonly tileWidth = TILE_SIZE
  readonly tileHeight = TILE_SIZE
  readonly hasAlphaChannel = true
  readonly errorEvent = new C.Event()
  readonly rectangle: C.Rectangle
  readonly minimumLevel: number
  readonly maximumLevel: number

  static async create(signal: AbortSignal) {
    const archive = await openArchive(signal)
    return new LandcoverProvider(archive, await archive.getHeader(), signal)
  }

  private constructor(private archive: PMTiles, private header: Header, private signal: AbortSignal) {
    this.rectangle = C.Rectangle.fromDegrees(header.minLon, header.minLat, header.maxLon, header.maxLat)
    this.minimumLevel = header.minZoom
    // 多绘制四级矢量细节，再往上由 Cesium 放大纹理。
    this.maximumLevel = header.maxZoom + 4
  }

  async requestImage(col: number, row: number, level: number) {
    const {header, signal} = this
    const canvas = createCanvas()
    const context = canvas.getContext("2d")
    for (let z = Math.min(level, header.maxZoom); z >= header.minZoom; z--) {
      if (signal.aborted) throw new DOMException("tile fetch aborted", "AbortError")
      const shift = level - z
      const x = col >> shift
      const y = row >> shift
      const tile = await this.archive.getZxy(z, x, y, signal)
      if (!tile) continue
      // 祖先瓦片覆盖范围是目标瓦片的 2^shift 倍, 平移到目标瓦片对应位置再绘制
      this.drawVectorTile(context, new Uint8Array(tile.data), shift, col - (x << shift), row - (y << shift))
      break
    }
    return canvas
  }

  // 将 MVT 瓦片内要素按 class_id 填色; shift/偏移以目标瓦片为单位
  private drawVectorTile(context: CanvasRenderingContext2D, data: Uint8Array, shift: number, offsetX: number, offsetY: number) {
    const vectorTile = new VectorTile(new PbfReader(data))
    const layer = vectorTile.layers[MVT_LAYER_NAME]
    if (!layer) return
    const scale = (TILE_SIZE * 2 ** shift) / layer.extent
    context.setTransform(scale, 0, 0, scale, -offsetX * TILE_SIZE, -offsetY * TILE_SIZE)
    for (let i = 0; i < layer.length; i++) {
      const feature = layer.feature(i)
      if (feature.type !== MVT_GEOMETRY_POLYGON) continue
      const color = CLASS_COLORS[feature.properties.class_id as number]
      if (!color) continue
      context.beginPath()
      for (const ring of feature.loadGeometry()) {
        context.moveTo(ring[0].x, ring[0].y)
        for (let j = 1; j < ring.length; j++) {
          context.lineTo(ring[j].x, ring[j].y)
        }
        context.closePath()
      }
      context.fillStyle = color
      context.fill("evenodd")
    }
  }
}

const createCanvas = () => {
  const canvas = document.createElement("canvas")
  canvas.width = TILE_SIZE
  canvas.height = TILE_SIZE
  return canvas
}
