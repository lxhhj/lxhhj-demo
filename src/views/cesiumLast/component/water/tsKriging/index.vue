<template>
  <Tdt_img_d />
  <Teleport v-if="legendHost" :to="legendHost">
    <div class="kriging-legend">
      <div class="extent-key"><span>青蓝线：站点外接范围</span><span>红线：插值计算范围</span></div>
      <template v-if="options.palette === 'class-break'">
        <div class="ramp">
          <span v-for="item in breaks" :key="item.min" :style="{background: item.color}"
                :title="`${item.min} – ${item.max}`" />
        </div>
        <div class="ticks">
          <span v-for="item in breaks" :key="item.min">{{ item.min }}</span>
          <span>{{ breaks[breaks.length - 1].max }}</span>
        </div>
      </template>
      <template v-else>
        <div class="ramp" :style="{background: gradient}" />
        <div class="ticks"><span>{{ low }}</span><span>{{ high }}</span></div>
      </template>
      <p v-if="error" role="alert">{{ error }}</p>
    </div>
  </Teleport>
  <YbPanl :key="selected.key" :selTimeRang="range" :defaultStartTime="range.start" :defaultRange="hours"
          timeType="m" :step="60000" @timeChange="changeTime" />
</template>

<script setup lang="ts">
import * as C from 'cesium'
import GUI from 'lil-gui'
import {computed, onBeforeUnmount, onMounted, reactive, ref} from 'vue'
import {usemapStore} from '@/store/modules/cesiumLastMap'
import {useprolusionStore} from '@/store/modules/prolusion'
import Tdt_img_d from '@/views/cesiumLast/component/effect/controlPanel/layerManagement/basicMap/tdt_img_d.vue'
import YbPanl from '../twoWater/ybPanl.vue'
import {breaks, datasets, type DatasetKey, stops} from './data'
import {TimeSeriesKrigingLayer} from './TimeSeriesKrigingLayer'

const mapStore = usemapStore()
const viewer: C.Viewer = mapStore.getCesiumViewer()
const clock = useprolusionStore()
const {advanceMs, baseIntervalMs, timeOffset} = clock.ybTime
const fontSize = document.documentElement.style.fontSize
const selected = reactive({key: 'data2' as DatasetKey})
const source = computed(() => datasets[selected.key])
const range = computed(() => {
  const {times} = source.value
  return {start: times[0], end: times[times.length - 1]}
})
const hours = computed(() => (range.value.end - range.value.start) / 3600000)
const options = reactive({
  split: 50, simulate: false, clip: true,
  sampling: 'linear' as 'linear' | 'nearest',
  palette: 'class-break' as 'class-break' | 'gradient',
  truncHead: false, truncTail: false
})
const visibility = {points: true, labels: true, extents: true}
const legendHost = ref<HTMLElement>()
const error = ref('')
const low = 0
const high = 11
const gradient = `linear-gradient(to right, ${stops.map(({value, color}) =>
  `${color} ${value * 100}%`).join(', ')})`
let gui: GUI | undefined
let layer: TimeSeriesKrigingLayer | undefined
const markers = new C.PointPrimitiveCollection()
const labels = new C.LabelCollection({scene: viewer.scene})

let outlines: C.GroundPolylinePrimitive | undefined

function updateExtents() {
  const {points, gridFor} = source.value
  const inner = C.Rectangle.fromCartographicArray(points.map(([x, y]) => C.Cartographic.fromDegrees(x, y)))
  const {west, south, east, north} = gridFor(options.split)
  const outer = C.Rectangle.fromDegrees(west, south, east, north)
  const collection = viewer.scene.groundPrimitives
  if (outlines) collection.remove(outlines)
  const geometryInstances = [inner, outer].map(rect => {
    const {west: w, south: s, east: e, north: n} = rect
    return new C.GeometryInstance({
      geometry: new C.GroundPolylineGeometry({
        positions: C.Cartesian3.fromRadiansArray([w, s, e, s, e, n, w, n]),
        arcType: C.ArcType.RHUMB, loop: true, width: 3
      }),
      attributes: {color: C.ColorGeometryInstanceAttribute.fromColor(rect === inner ? C.Color.CYAN : C.Color.RED)}
    })
  })
  outlines = collection.add(new C.GroundPolylinePrimitive({
    geometryInstances, show: visibility.extents, allowPicking: false,
    appearance: new C.PolylineColorAppearance({translucent: false}),
    classificationType: C.ClassificationType.TERRAIN
  }))
}

function locate() {
  const {rings, gridFor} = source.value
  const {west, south, east, north} = gridFor(options.split)
  const extent = C.Rectangle.fromCartographicArray([[west, south], [east, north], ...rings.flat()].map(
    ([lng, lat]) => C.Cartographic.fromDegrees(lng, lat)
  ))
  const dx = extent.width * 0.18
  const dy = extent.height * 0.18
  viewer.camera.setView({destination: new C.Rectangle(
    extent.west - dx, extent.south - dy, extent.east + dx, extent.north + dy
  )})
}

function addStations() {
  markers.removeAll()
  labels.removeAll()
  for (const [lng, lat] of source.value.points) {
    const position = C.Cartesian3.fromDegrees(lng, lat)
    markers.add({
      position, pixelSize: 6, color: C.Color.WHITE, outlineWidth: 1.5,
      outlineColor: C.Color.fromCssColorString('#10283b'), disableDepthTestDistance: Infinity
    })
    labels.add({
      position, text: '', font: 'bold 13px Arial', fillColor: C.Color.WHITE,
      style: C.LabelStyle.FILL_AND_OUTLINE, outlineColor: C.Color.fromCssColorString('#10283b'),
      outlineWidth: 3, verticalOrigin: C.VerticalOrigin.BOTTOM,
      pixelOffset: new C.Cartesian2(0, -5), disableDepthTestDistance: Infinity
    })
  }
}

function updateLabels(values: number[]) {
  for (let i = 0; i < labels.length; i++) {
    labels.get(i).text = Number.isFinite(values[i]) ? values[i].toFixed(1) : '—'
  }
  viewer.scene.requestRender()
}

function changeTime(timestamp: number) {
  layer?.setTime(timestamp)
}

function configure() {
  error.value = ''
  layer?.configure({...options, simulate: selected.key === 'data3' && options.simulate})
}

function initGui() {
  gui = new GUI({title: 'tsKriging'})
  gui.add(selected, 'key', {
    'data · 随机站点': 'data',
    'data1 · 公安县网格': 'data1',
    'data2 · GNSS 时序': 'data2',
    'data3 · 靖州固定值': 'data3'
  }).name('数据源').onChange(() => {
    simulation.show(selected.key === 'data3')
    loadSource()
  })
  gui.add({locate}, 'locate').name('定位到站点范围')
  gui.add(visibility, 'points').name('站点').onChange(() => {
    markers.show = visibility.points
    viewer.scene.requestRender()
  })
  gui.add(visibility, 'labels').name('数值标签').onChange(() => {
    labels.show = visibility.labels
    viewer.scene.requestRender()
  })
  gui.add(visibility, 'extents').name('范围线框').onChange(() => {
    if (outlines) outlines.show = visibility.extents
    viewer.scene.requestRender()
  })
  const folder = gui.addFolder('克里金插值')
  folder.add(options, 'split', 10, 200, 1).name('网格分割数').onFinishChange(() => {
    updateExtents()
    configure()
  })
  const simulation = folder.add(options, 'simulate').name('模拟数据').onChange(configure).hide()
  folder.add(options, 'clip').name('边界裁剪').onChange(configure)
  folder.add(options, 'sampling', {线性: 'linear', 最近邻: 'nearest'}).name('采样方式').onChange(configure)
  folder.add(options, 'palette', {分级: 'class-break', 渐变: 'gradient'}).name('色带映射').onChange(configure)
  folder.add(options, 'truncHead').name('截断低值').onChange(configure)
  folder.add(options, 'truncTail').name('截断高值').onChange(configure)
  legendHost.value = folder.$children
}

function loadSource() {
  clock.stopYbPlay()
  layer?.destroy()
  locate()
  updateExtents()
  addStations()
  layer = new TimeSeriesKrigingLayer(viewer, source.value, updateLabels, message => { error.value = message })
  configure()
}

onMounted(() => {
  document.documentElement.style.fontSize = '10px'
  clock.setYbTime({advanceMs: 120000, baseIntervalMs: 33})
  viewer.scene.primitives.add(markers)
  viewer.scene.primitives.add(labels)
  initGui()
  // 右下角"全图"跳转到当前数据源的站点范围
  mapStore.setCurLocate(locate)
  loadSource()
})

onBeforeUnmount(() => {
  mapStore.setCurLocate(null)
  clock.stopYbPlay()
  clock.setYbTime({advanceMs, baseIntervalMs, timeOffset})
  document.documentElement.style.fontSize = fontSize
  gui?.destroy()
  layer?.destroy()
  if (!viewer.isDestroyed()) {
    if (outlines) viewer.scene.groundPrimitives.remove(outlines)
    viewer.scene.primitives.remove(labels)
    viewer.scene.primitives.remove(markers)
    viewer.scene.requestRender()
  }
})
</script>

<style scoped>
.kriging-legend {padding: 8px; font-size: 12px; font-variant-numeric: tabular-nums}
.extent-key {display: grid; gap: 5px; margin-bottom: 10px; color: #eee}
.extent-key span {display: flex; align-items: center; gap: 8px}
.extent-key span::before {content: ''; width: 24px; height: 3px; background: cyan}
.extent-key span + span::before {background: red}
.ramp, .ticks {display: flex; justify-content: space-between}
.ramp {height: 12px; margin-bottom: 4px}
.ramp span {flex: 1}
.kriging-legend p {margin: 8px 0 0; color: #ffdb93; overflow-wrap: anywhere}
</style>
