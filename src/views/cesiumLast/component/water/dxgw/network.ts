import * as C from 'cesium'
import {along, length} from '@turf/turf'
import type {FeatureCollection, LineString, Point} from 'geojson'
import junctions from './data/junction.geojson?raw'
import pipelines from './data/pipeline.geojson?raw'
import junctionIcon from './junction.png'
import {PipeMaterialProperty} from './pipeMaterial'

const pipe = new PipeMaterialProperty(C.Color.fromCssColorString('#ff9620'), 2)
const highlighted = new PipeMaterialProperty(C.Color.fromCssColorString('#409eff'), 4)
const tint = C.Color.fromCssColorString('#8ecaff')

type NetworkData<G extends Point | LineString> = FeatureCollection<G, {name: string}>

export function createNetwork() {
  const nodes = new C.CustomDataSource('检查井')
  const lines = new C.CustomDataSource('管道')
  const points = JSON.parse(junctions) as NetworkData<Point>
  const paths = JSON.parse(pipelines) as NetworkData<LineString>
  const locations: C.Cartesian3[] = []

  for (const {geometry, properties} of points.features) {
    const [lon, lat] = geometry.coordinates
    const position = C.Cartesian3.fromDegrees(lon, lat)
    locations.push(position)
    nodes.entities.add({
      name: properties.name, position,
      billboard: {image: junctionIcon, width: 24, height: 24, disableDepthTestDistance: Infinity}
    })
  }
  for (const {geometry, properties} of paths.features) {
    const positions = geometry.coordinates.map(([lon, lat]) => C.Cartesian3.fromDegrees(lon, lat))
    locations.push(...positions)
    // 贴地折线两侧各留 1 px 给材质的抗锯齿过渡。
    const [lon, lat] = along(geometry, length(geometry) / 2).geometry.coordinates
    lines.entities.add({
      name: properties.name, position: C.Cartesian3.fromDegrees(lon, lat),
      polyline: {positions, width: 4, clampToGround: true, material: pipe}
    })
  }

  // 单独覆盖高亮线，移动鼠标时无需拆分并重建整批常态管道。
  const overlay = lines.entities.add({
    show: false,
    polyline: {width: 6, clampToGround: true, material: highlighted, zIndex: 1}
  })
  let active: C.Entity | undefined
  function highlight(entity?: C.Entity) {
    if (entity === overlay) return active
    if (entity === active) return active
    if (active?.billboard) {
      active.billboard.scale = new C.ConstantProperty(1)
      active.billboard.color = new C.ConstantProperty(C.Color.WHITE)
    }
    overlay.show = false
    active = entity
    if (entity?.billboard) {
      entity.billboard.scale = new C.ConstantProperty(1.35)
      entity.billboard.color = new C.ConstantProperty(tint)
    } else if (entity?.polyline) {
      overlay.polyline!.positions = entity.polyline.positions
      overlay.show = true
    }
    return active
  }

  return {nodes, lines, highlight, extent: C.Rectangle.fromCartesianArray(locations)}
}
