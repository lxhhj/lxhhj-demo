<template>
  <div class="hsfx-wrap">
    <Tdt_img_d/>
    <div v-if="error" class="status" role="alert">{{ error }} <button @click="load">重试</button></div>
    <YbPanl v-else-if="duration" :time="time" :duration="duration" :playing="playing" :rate="rate"
            @seek="seek" @toggle="toggle" @rate="rate = $event" @reset="reset"/>
    <div v-else-if="settings.scene" class="status">正在加载 {{ settings.scene }} 洪水网格…</div>
    <div v-if="particleError" class="status" role="alert">{{ particleError }}</div>
    <template v-if="hosts && duration">
      <Teleport :to="hosts.height">
        <div class="height-ramp"><label>{{ fixed(zRange[0]) }}</label><i/><label>{{ fixed(zRange[1]) }}</label></div>
      </Teleport>
      <Teleport :to="hosts.series">
        <div class="levels">
          <i v-for="c in palette" :key="c" :style="{background:c}"/>
          <label v-for="(v,i) in limits" :key="i" :style="{bottom: i*20+'%'}">{{ fixed(v) }}</label>
        </div>
      </Teleport>
      <Teleport :to="hosts.arrow">
        <ArrowSelect v-model="arrows.shape" :arrows="arrowImages" @update:model-value="redrawFlow"/>
      </Teleport>
      <Teleport :to="hosts.flow">
        <div v-show="arrows.colorBySpeed" class="flow-ramp">
          <i :style="{background: `linear-gradient(to top, ${flowColors.join(',')})`}"/>
          <label>{{ fixed(flowRange[1]) }}</label><label>{{ fixed(flowRange[0]) }}</label>
        </div>
      </Teleport>
    </template>
  </div>
</template>

<script setup lang="ts">
import {computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef} from 'vue'
import {BoundingSphere, Color, HeadingPitchRange, Matrix4} from 'cesium'
import GUI from 'lil-gui'
import YbPanl from './ybPanl/index.vue'
import ArrowSelect from 'web/components/arrow-select.vue'
import Tdt_img_d from '@/views/cesiumLast/component/effect/controlPanel/layerManagement/basicMap/tdt_img_d.vue'
import {usemapStore} from '@/store/modules/cesiumLastMap'
import {loadFlood, type FloodData} from './lib/data-source'
import {MeshParticleFlow} from '../WaterMesh/lib/mesh-particle'
import {buildParticleData} from './lib/particle-data'
import {MeshLayer, colors, levelColors} from './lib/mesh-layer'
import {FlowLayer, flowArrows, flowColors, flowName} from './lib/flow-layer'

const mapStore = usemapStore()
const viewer = mapStore.getCesiumViewer()
const defaults = () => ({field: 'Depth', scalar: true, elevation: false, grid: false,
  opacity: 1, lineColor: '#ffffff', alpha: 0.1})
const arrowDefaults = () => ({show: true, opacity: 1, spacing: 15, size: 20, minSize: 10, maxSize: 20,
  scale: false, colorBySpeed: true, color: '#ff0000', shape: flowArrows.arrow2})
const settings = reactive({scene: 'lh', ...defaults()})
const arrows = reactive(arrowDefaults())
const arrowImages = Object.values(flowArrows)
const hosts = shallowRef<Record<string, HTMLElement>>()
const duration = ref(0), time = ref(0), rate = ref(1)
const playing = ref(false), busy = ref(false), error = ref('')
const zRange = ref<number[]>([]), flowRange = ref<number[]>([]), limits = ref<number[]>([])
const palette = computed(() => settings.field === 'Depth' ? colors : levelColors)
const fixed = (v: number) => v === Infinity ? '∞' : v.toFixed(1)
let gui: GUI, data: FloodData | undefined, mesh: MeshLayer | undefined, flow: FlowLayer | undefined
let controller: AbortController | undefined, revision = 0, raf = 0, last = 0
let seekTimer: ReturnType<typeof setTimeout>

const particleError = ref('')
const particles = {enabled: false, count: 65536, arrows: true}
const params = {advect: 2.5, fade: 0.93, life: 6, dropRate: 0.02, brightness: 1, pointSize: 1,
  blendMode: 'normal' as 'normal' | 'add' | 'alpha'}
let particleFlow: MeshParticleFlow | undefined
let sampling: ReturnType<typeof buildParticleData> | undefined
let particleFolder: GUI

function releaseParticles() {
  mesh?.setParticleTexture(undefined)
  particleFlow?.destroy()
  particleFlow = undefined
}

function particleFrame(model: FloodData, layer: MeshLayer, a: Float32Array, b: Float32Array, blend: number) {
  if (!sampling) {
    sampling = buildParticleData(model)
    layer.setParticleUV(sampling.uv)
  }
  const t = sampling.update(a, b, blend)
  if (particleFlow) {
    particleFlow.setTime(t)
    return
  }
  const engine = new MeshParticleFlow({viewer, ...sampling, ...params, count: particles.count,
    speedMax: model.ranges[flowName][1], minSpeed: 0.001,
    onViewChange(view, texture) {
      layer.setParticleView(view)
      layer.setParticleTexture(texture)
    }
  })
  particleFlow = engine
  engine.setShowArrows(particles.arrows)
  engine.setTime(t)
  layer.setParticleView(engine.viewRect)
  layer.setParticleTexture(engine.texture)
  engine.start()
}

function switchParticles() {
  particleError.value = ''
  releaseParticles()
  if (!particles.enabled) sampling = undefined
  particleFolder.show(particles.enabled).open(particles.enabled)
  changeField()
}

function locate() {
  if (!data) return
  const sphere = BoundingSphere.fromVertices(data.positions as unknown as number[])
  viewer.camera.viewBoundingSphere(sphere, new HeadingPitchRange(0, -Math.PI/2, 0))
  // viewBoundingSphere 内部使用 lookAt；保留当前视角，解除绕模型中心旋转的约束。
  viewer.camera.lookAtTransform(Matrix4.IDENTITY)
  viewer.scene.requestRender()
}

function style() {
  if (!mesh) return
  const {grid, elevation, opacity, scalar} = settings
  Object.assign(mesh, {grid, elevation, opacity, scalar})
  mesh.lineColor = Color.fromCssColorString(settings.lineColor).withAlpha(settings.alpha)
  viewer.scene.requestRender()
}

type FramePair = { i: number; j: number; blend: number; update?: (blend: number) => void }
let currentPair: FramePair | undefined

async function renderTime() {
  if (!data || !mesh) return
  const model = data, layer = mesh
  const {field, scalar} = settings
  const {times, frame, ranges} = model
  const end = times.findIndex(t => t >= time.value)
  const j = end < 0 ? times.length-1 : end
  const i = Math.max(0, j-1)
  const blend = i === j ? 0 : (time.value-times[i])/(times[j]-times[i])
  // 场景、字段和显示模式变化由 dispose/changeField 主动失效。
  if (currentPair?.i === i && currentPair.j === j) {
    currentPair.blend = blend
    try { currentPair.update?.(blend) } catch (e) { fail(e) }
    return
  }
  const id = ++revision
  const active: FramePair = { i, j, blend }
  currentPair = active
  const pair = (name: string) => {
    const first = frame(name, i)
    return Promise.all([first, i === j ? first : frame(name, j)])
  }
  busy.value = true
  try {
    const [values, vectors] = await Promise.all([scalar && !particles.enabled && pair(field), (particles.enabled || arrows.show) && pair(flowName)])
    if (revision !== id) return
    if (layer.waterLevel !== (field === 'Water Level') || !limits.value.length) {
      const [min, max] = ranges[field]
      layer.waterLevel = field === 'Water Level'
      layer.breaks = layer.waterLevel ? colors.map((_, k) => min + (max-min)*k/5) : [0.01, 0.5, 1, 2, 3]
      limits.value = [...layer.breaks, layer.waterLevel ? max : Infinity]
    }
    style()
    active.update = blend => {
      if (values) layer.setFrame(values[0], values[1], blend)
      if (vectors && particles.enabled) {
        try {
          particleFrame(model, layer, vectors[0], vectors[1], blend)
        } catch (e) {
          particles.enabled = false
          switchParticles()
          particleError.value = `粒子流初始化失败：${e instanceof Error ? e.message : e}`
        }
      } else if (vectors) {
        flow ??= new FlowLayer(viewer, model, arrows)
        flow.setFrame(vectors[0], vectors[1], blend)
      }
    }
    active.update(active.blend)
  } catch (e) {
    if (id === revision) fail(e)
  } finally {
    if (id === revision) busy.value = false
  }
}

function changeField() {
  currentPair = undefined
  if (!arrows.show || particles.enabled) { flow?.destroy(); flow = undefined }
  if (mesh) mesh.scalar = false
  void renderTime()
}

function stop() {
  playing.value = false
  cancelAnimationFrame(raf)
  clearTimeout(seekTimer)
}
function tick(now: number) {
  if (!busy.value) {
    // 1× 每秒播放五分钟模拟时间，等待网络期间不跳帧。
    time.value = Math.min(duration.value, time.value + (now-last)*0.3*rate.value)
    void renderTime()
    if (time.value >= duration.value) return stop()
  }
  last = now
  raf = requestAnimationFrame(tick)
}
function toggle() {
  if (playing.value) return stop()
  clearTimeout(seekTimer)
  if (time.value >= duration.value) time.value = 0
  playing.value = true
  last = performance.now()
  void renderTime()
  raf = requestAnimationFrame(tick)
}
function seek(seconds: number) {
  time.value = seconds
  stop()
  ++revision
  currentPair = undefined
  seekTimer = setTimeout(renderTime, 75)
}
function reset() {
  stop()
  time.value = 0
  rate.value = 1
  void renderTime()
}
function dispose() {
  stop()
  ++revision
  currentPair = undefined
  controller?.abort()
  releaseParticles()
  sampling = undefined
  particleError.value = ''
  flow?.destroy(); flow = undefined
  mesh?.destroy(); mesh = undefined
  data = undefined
  busy.value = false
}
function fail(e: unknown) {
  dispose()
  error.value = e instanceof Error ? `洪水数据加载失败：${e.message}` : '洪水数据加载失败'
}
async function load() {
  dispose()
  error.value = ''
  time.value = duration.value = 0
  limits.value = []
  if (!settings.scene) return
  controller = new AbortController()
  const {signal} = controller
  try {
    const model = await loadFlood(settings.scene, signal)
    if (signal.aborted) return
    data = model
    mesh = new MeshLayer(viewer, model)
    mesh.scalar = false
    duration.value = model.times[model.times.length-1]
    flowRange.value = model.ranges[flowName]
    zRange.value = model.ranges.Z
    locate()
    await renderTime()
  } catch (e) {
    if (!signal.aborted) fail(e)
  }
}

function redrawFlow() {
  flow?.draw()
}

function setupGui() {
  gui = new GUI({title: 'hsfx'})
  const type = gui.add(settings, 'scene', ['bgh', 'lh']).name('type').onChange(changeScene)
  const grid = gui.addFolder('网格')
  grid.add(settings, 'grid').name('show').onChange(style)
  grid.addColor(settings, 'lineColor').name('color').onChange(style)
  grid.add(settings, 'alpha', 0, 1, 0.01).onChange(style)
  const height = gui.addFolder('高程').close()
  height.add(settings, 'elevation').name('show').onChange(style)
  const series = gui.addFolder('时序数据').close()
  series.add(settings, 'scalar').name('show').onChange(changeField)
  series.add(settings, 'opacity', 0, 1, 0.01).onChange(style)
  series.add(settings, 'field', ['Depth', 'Water Level']).name('数据源').onChange(changeField)
  const field = gui.addFolder('流场').close()
  field.add(arrows, 'show').onChange(changeField)
  field.add(arrows, 'opacity', 0, 1, 0.01).onChange(redrawFlow)
  const arrow = field.add(arrows, 'shape').name('arrow')
  arrow.$widget.remove()
  field.add(arrows, 'spacing', 10, 80, 1).name('gap').onChange(redrawFlow)
  field.add(arrows, 'scale').name('sizeMapping').onChange(mapping)
  const min = field.add(arrows, 'minSize', 10, 80, 1).onChange(() => {
    arrows.minSize = Math.min(arrows.minSize, arrows.maxSize)
    min.updateDisplay()
    redrawFlow()
  })
  const max = field.add(arrows, 'maxSize', 10, 80, 1).onChange(() => {
    arrows.maxSize = Math.max(arrows.minSize, arrows.maxSize)
    max.updateDisplay()
    redrawFlow()
  })
  const size = field.add(arrows, 'size', 10, 80, 1).onChange(redrawFlow)
  field.add(arrows, 'colorBySpeed').name('colorMapping').onChange(mapping)
  const color = field.addColor(arrows, 'color').name('arrowColor').onChange(redrawFlow)
  hosts.value = {height: height.$children, series: series.$children, arrow: arrow.domElement, flow: field.$children}
  function mapping() {
    min.show(arrows.scale)
    max.show(arrows.scale)
    size.show(!arrows.scale)
    color.show(!arrows.colorBySpeed)
    redrawFlow()
  }
  function changeScene() {
    Object.assign(settings, defaults())
    Object.assign(arrows, arrowDefaults())
    gui.controllersRecursive().forEach(c => c.updateDisplay())
    for (const folder of gui.folders) folder.show(!!settings.scene).open(folder === grid)
    if (!settings.scene) particles.enabled = false
    particleFolder.show(particles.enabled).open(particles.enabled)
    void load()
    mapping()
  }
  gui.add(particles, 'enabled').name('粒子流').listen().onChange(switchParticles)
  particleFolder = gui.addFolder('粒子流 (GPU)').hide()
  const apply = () => particleFlow?.applyParams(params)
  particleFolder.add(params, 'blendMode', {'覆盖式(推荐)': 'normal', '纯加法': 'add', 'src_alpha 加权加法': 'alpha'})
    .name('混合模式').onChange(() => {
      params.brightness = {normal: 1, add: 0.05, alpha: 0.15}[params.blendMode]
      brightness.updateDisplay()
      apply()
    })
  particleFolder.add(particles, 'count', {'65k': 65536, '262k': 262144, '1M': 1048576}).name('粒子数').onChange(switchParticles)
  particleFolder.add(params, 'advect', 0.5, 20, 0.5).name('推进').onChange(apply)
  particleFolder.add(params, 'fade', 0.9, 0.999, 0.001).name('拖尾保留').onChange(apply)
  const brightness = particleFolder.add(params, 'brightness', 0.005, 1, 0.005).name('亮度').onChange(apply)
  particleFolder.add(params, 'pointSize', 0.5, 4, 0.5).name('粒子大小(px)').onChange(apply)
  particleFolder.add(params, 'life', 1, 20, 1).name('寿命(s)').onChange(apply)
  particleFolder.add(params, 'dropRate', 0, 0.2, 0.005).name('回收流速(m/s)').onChange(apply)
  particleFolder.add(particles, 'arrows').name('流向箭头').onChange(() => particleFlow?.setShowArrows(particles.arrows))
  particleFolder.add({reset: () => particleFlow?.reseed()}, 'reset').name('↻ 重置粒子')
  gui.add({reset: () => type.setValue('')}, 'reset')
  mapping()
}

onMounted(() => {
  setupGui()
  // 右下角"全图"跳转到当前场景范围，数据未加载时回到默认视角
  mapStore.setCurLocate(() => {
    if (!data) return false
    locate()
  })
  void load()
})
onBeforeUnmount(() => {
  mapStore.setCurLocate(null)
  dispose()
  gui?.destroy()
})
</script>

<style scoped>
.status { position: absolute; left: 50%; bottom: 65px; transform: translateX(-50%); padding: 8px 16px; background: #102538eb; color: white; pointer-events: auto; }
.height-ramp { display: flex; align-items: center; gap: 4px; padding: 10px 20px; }
.height-ramp i { flex: 1; height: 24px; background: linear-gradient(to right, black, white); }
.levels, .flow-ramp { position: relative; display: flex; margin: 10px; }
.levels { flex-direction: column-reverse; height: 120px; }
.levels i { width: 24px; height: 24px; }
.levels label { position: absolute; left: 29px; transform: translateY(50%); }
.flow-ramp { flex-direction: column; justify-content: space-between; height: 72px; padding-left: 30px; }
.flow-ramp i { position: absolute; inset: 0 auto 0 0; width: 24px; }
</style>
