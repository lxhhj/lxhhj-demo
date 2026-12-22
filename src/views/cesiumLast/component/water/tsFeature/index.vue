<template>
  <Tdt_img_d/>
  <Teleport v-if="legendHost" :to="legendHost">
    <div class="ts-legend" role="status">
      <p v-if="loading">正在加载 {{ metric }}…</p>
      <p v-else-if="error">{{ error }} <button @click="load">重试</button></p>
      <template v-else>
        <div class="ramp" :style="{background: style.steps ? 'none' : `linear-gradient(to right,${colors.join(',')})`}">
          <template v-if="style.steps"><i v-for="color in colors" :key="color" :style="{background:color}"/></template>
        </div>
        <div class="ticks"><span>0</span><span v-if="max">{{ +max.toPrecision(5) }}</span></div>
        <p v-if="unverified">节点每帧 6665 列，仅按文件顺序预览前 6555 列。请用模型列序表核对点位。</p>
        <div v-if="selected >= 0" class="ticks"><span>{{ selectedName }}</span><strong>{{ metric }}: {{ value }}</strong></div>
      </template>
    </div>
  </Teleport>
  <YbPanl :selTimeRang="range" :defaultStartTime="start" :defaultRange="frames - 1" timeType="h" :step="hour" @timeChange="changeTime"/>
</template>

<script setup lang="ts">
import * as C from 'cesium'
import GUI from 'lil-gui'
import {onBeforeUnmount, onMounted, reactive, ref, watch} from 'vue'
import {usemapStore} from '@/store/modules/cesiumLastMap'
import {useprolusionStore} from '@/store/modules/prolusion'
import Tdt_img_d from '@/views/cesiumLast/component/effect/controlPanel/layerManagement/basicMap/tdt_img_d.vue'
import YbPanl from '../twoWater/ybPanl.vue'
import {colors, createLoader, frameAt, frames, hour, range, sources, start, type Series, type Source} from './lib/feature-data'
import {FeatureLayer} from './lib/feature-layer'

const mapStore = usemapStore()
const viewer = mapStore.getCesiumViewer()
const clock = useprolusionStore()
const source = ref<Source>('node'), metric = ref('COD')
const style = reactive({size: 6, width: 6, upright: false, shape: 1, steps: false})
const loading = ref(true), error = ref(''), grid = ref(false), unverified = ref(false)
const selected = ref(-1), selectedName = ref(''), value = ref(''), max = ref(0)
const fetchSeries = createLoader(import.meta.env.VITE_APP_MODELDATA)
let request: AbortController | undefined, layer: FeatureLayer | undefined, data: Series | undefined
let handler: C.ScreenSpaceEventHandler, tiles: C.ImageryLayer | undefined
let time = start
const fontSize = document.documentElement.style.fontSize
const {advanceMs, baseIntervalMs, timeOffset} = clock.ybTime

const legendHost = ref<HTMLElement>()
let gui: GUI
function initGui() {
  gui = new GUI({title: 'tsFeature'})
  gui.add(grid, 'value').name('瓦片分割线')
  const sourceControl = gui.add(source, 'value', Object.keys(sources)).name('数据源')
  const seriesControl = gui.add(metric, 'value', sources[source.value].series).name('系列').onChange(load)
  const folder = gui.addFolder('图层渲染控制')
  const points = [
    folder.add(style, 'size', 2, 20, 1).name('pointSize'),
    folder.add(style, 'upright').name('isUpright'),
    folder.add(style, 'shape', {圆形: 1, 方形: 0, 三角形: 2}).name('pointStyle')
  ]
  const width = folder.add(style, 'width', 1, 20, 1).name('lineWidth').hide()
  folder.add(style, 'steps', {gradient: false, 'class-break': true}).name('色带映射')
  legendHost.value = folder.$children
  sourceControl.onChange((key: Source) => {
    const options = sources[key].series
    metric.value = options[0]
    seriesControl.options(options).updateDisplay()
    points.forEach(control => control.show(key === 'node'))
    width.show(key === 'link')
    load()
  })
}
async function load() {
  request?.abort()
  request = new AbortController()
  const {signal} = request
  loading.value = true
  error.value = ''
  selected.value = -1
  data = undefined
  if (layer) layer.show = false
  viewer.scene.requestRender()
  try {
    const result = await fetchSeries(source.value, metric.value, signal)
    if (signal.aborted) return
    if (layer?.key !== source.value) {
      if (layer) viewer.scene.primitives.remove(layer)
      layer = new FeatureLayer(viewer, source.value, result.features, style)
      viewer.scene.primitives.add(layer)
    }
    data = result.data
    layer.selected = -1
    layer.setData(data, time)
    max.value = data.max
    unverified.value = data.legacyNodes
    viewer.scene.requestRender()
  } catch (e) {
    if (!signal.aborted) error.value = e instanceof Error ? e.message : '模型数据加载失败'
  } finally {
    if (!signal.aborted) loading.value = false
  }
}
function changeTime(ms: number) {
  time = ms
  if (!layer || !data) return
  layer.setTime(time)
  if (selected.value >= 0) {
    const {a, b, fraction} = frameAt(time)
    const x = data.values[a * data.stride + selected.value], y = data.values[b * data.stride + selected.value]
    value.value = String(+(x + (y - x) * fraction).toPrecision(5))
  }
  viewer.scene.requestRender()
}
watch(style, () => viewer.scene.requestRender())
watch(grid, visible => {
  if (!tiles && visible) {
    tiles = viewer.imageryLayers.addImageryProvider(new C.TileCoordinatesImageryProvider({
      tilingScheme: new C.WebMercatorTilingScheme(),
      color: C.Color.WHITE
    }))
  }
  if (tiles) tiles.show = visible
  viewer.scene.requestRender()
})
// 本模块的当前视角，右下角"全图"跳转到这里
const locate = () => viewer.camera.setView({destination: C.Cartesian3.fromDegrees(115.994105, 29.666986, 14500)})
onMounted(() => {
  initGui()
  document.documentElement.style.fontSize = '10px'
  clock.setYbTime({advanceMs: hour, baseIntervalMs: 990})
  locate()
  mapStore.setCurLocate(locate)
  handler = new C.ScreenSpaceEventHandler(viewer.canvas)
  handler.setInputAction(({position}: {position: C.Cartesian2}) => {
    if (!layer?.show) return
    const hit = viewer.scene.pick(position)
    selected.value = layer.selected = hit?.primitive === layer ? hit.id : -1
    const props = layer.features[selected.value]?.properties
    selectedName.value = props?.Name || `#${props?.OBJECTID ?? selected.value + 1}`
    changeTime(time)
  }, C.ScreenSpaceEventType.LEFT_CLICK)
  load()
})
onBeforeUnmount(() => {
  mapStore.setCurLocate(null)
  gui?.destroy()
  request?.abort()
  handler?.destroy()
  clock.stopYbPlay()
  clock.setYbTime({advanceMs, baseIntervalMs, timeOffset})
  document.documentElement.style.fontSize = fontSize
  if (!viewer.isDestroyed()) {
    if (layer) viewer.scene.primitives.remove(layer)
    if (tiles) viewer.imageryLayers.remove(tiles)
  }
})
</script>

<style scoped>
.ts-legend {padding:0 6px 8px; font-variant-numeric:tabular-nums}
.ramp,.ticks {display:flex; justify-content:space-between; align-items:center}
i {flex:1}
.ramp {margin:10px 0 4px; height:10px}
i {height:100%}
.ticks {font-size:12px; gap:8px; overflow-wrap:anywhere}
strong {color:#58dbcc}
p {font-size:13px; margin:8px 0 0; color:#ffdb93}
</style>
