<template>
  <div class="monomer-demo">
    <Tdt_img_d/>
    <div v-if="status" class="notice" role="status">{{ status }}</div>
    <div v-else-if="focus && options.info" class="notice" :class="{locked: selected}">
      <strong>{{ focus.id }}F</strong>
      <span>{{ selected ? '已锁定' : '点击锁定' }}</span>
      <span>{{ +focus.bottom.toFixed(2) }} – {{ +focus.top.toFixed(2) }} m</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import {computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef} from 'vue'
import * as C from 'cesium'
import GUI, {type Controller} from 'lil-gui'
import {usemapStore} from '@/store/modules/cesiumLastMap'
import Tdt_img_d from '@/views/cesiumLast/component/effect/controlPanel/layerManagement/basicMap/tdt_img_d.vue'
import {makeBuilding, modelUrl} from './building'
import {createRenderer, modes, type Mode, type Renderer} from './renderers'

const mapStore = usemapStore()
const viewer = mapStore.getCesiumViewer() as C.Viewer
const defaults = {
  mode: 'dynamic' as Mode, base: 15, height: 4.5, count: 5, padding: 1.5,
  hover: true, click: true, info: true, outline: false, opacity: 0.65,
  hoverColor: '#17e5ff', selectedColor: '#ffad32', floor: 0
}
const options = reactive({...defaults})
const building = shallowRef(makeBuilding(options.base, options.height, options.count, options.padding))
const selected = ref(0)
const hovered = ref(0)
const focus = computed(() => building.value.floors[(selected.value || hovered.value) - 1])
const status = ref('正在加载倾斜摄影模型…')
let gui: GUI
let floorControl: Controller
let handler: C.ScreenSpaceEventHandler
let tileset: C.Cesium3DTileset | undefined
let renderer: Renderer | undefined
let guides: C.Primitive | undefined
let disposed = false
let timer: number | undefined
const cursor = new C.Cartesian2()

function locate() {
  const b = building.value
  viewer.camera.viewBoundingSphere(new C.BoundingSphere(b.center, b.bounds.radius),
    new C.HeadingPitchRange(C.Math.toRadians(14), C.Math.toRadians(-22), b.bounds.radius * 3.6))
  viewer.camera.lookAtTransform(C.Matrix4.IDENTITY)
}

function paint() {
  const color = C.Color.fromCssColorString(selected.value ? options.selectedColor : options.hoverColor)
  renderer?.paint(focus.value?.id ?? 0, color.withAlpha(options.opacity))
  viewer.scene.requestRender()
}

function leave() {
  window.clearTimeout(timer)
  timer = undefined
  if (hovered.value) {
    hovered.value = 0
    paint()
  }
}

function lock(id: number) {
  leave()
  selected.value = options.floor = id
  floorControl.updateDisplay()
  paint()
}

function move({endPosition}: C.ScreenSpaceEventHandler.MotionEvent) {
  if (!renderer || !options.hover || selected.value) return
  C.Cartesian2.clone(endPosition, cursor)
  if (timer !== undefined) return
  timer = window.setTimeout(() => {
    timer = undefined
    const id = renderer?.pick(cursor) ?? 0
    if (id === hovered.value) return
    hovered.value = id
    paint()
  }, 50)
}

function drawGuides() {
  if (guides) viewer.scene.primitives.remove(guides)
  guides = undefined
  if (!options.outline) return
  // 调试线关闭拾取，避免抢走分类体或模型的命中结果。
  const b = building.value
  const instances = [b.base, ...b.floors.map(f => f.top)].map(z => {
    const positions = b.hierarchy.positions.map(p => {
      const c = C.Cartographic.fromCartesian(p)
      return C.Cartesian3.fromRadians(c.longitude, c.latitude, z)
    })
    return new C.GeometryInstance({
      geometry: new C.PolylineGeometry({positions: [...positions, positions[0]], width: 1.5,
        vertexFormat: C.PolylineColorAppearance.VERTEX_FORMAT}),
      attributes: {color: C.ColorGeometryInstanceAttribute.fromColor(C.Color.WHITE.withAlpha(0.75))}
    })
  })
  guides = viewer.scene.primitives.add(new C.Primitive({geometryInstances: instances,
    appearance: new C.PolylineColorAppearance(), allowPicking: false, asynchronous: false}))
}

function switchMode() {
  leave()
  if (!tileset) return
  renderer?.destroy()
  renderer = undefined
  if ((options.mode === 'shader' || options.mode === 'dynamic') && !viewer.scene.pickPositionSupported) {
    status.value = '当前设备不支持深度拾取，请切换到 Entity 或批量模式'
    return
  }
  if ((options.mode === 'classification' || options.mode === 'dynamic') && !C.ClassificationPrimitive.isSupported(viewer.scene)) {
    status.value = '当前设备不支持分类渲染，请切换到其他方式'
    return
  }
  renderer = createRenderer(options.mode, viewer, tileset, building.value)
  status.value = ''
  paint()
}

function rebuild() {
  building.value = makeBuilding(options.base, options.height, options.count, options.padding)
  if (selected.value > options.count) selected.value = options.floor = 0
  const choices: Record<string, number> = {'自动拾取': 0}
  for (const floor of building.value.floors) choices[`${floor.id}F`] = floor.id
  floorControl.options(choices).updateDisplay()
  drawGuides()
  switchMode()
}

function reset() {
  Object.assign(options, defaults)
  selected.value = 0
  rebuild()
  gui.controllersRecursive().forEach(control => control.updateDisplay())
  locate()
}

function createPanel() {
  gui = new GUI({title: '模型单体化 · 方案对比', width: 300})
  gui.add(options, 'mode', modes).name('实现方式').onChange(switchMode)
  const pickSource: Record<Mode, string> = {
    entity: '楼层辅助面', classification: '模型表面分类区域', shader: '模型表面深度',
    batch: '批量辅助面实例', dynamic: '模型表面深度'
  }
  gui.add({get source() { return pickSource[options.mode] }}, 'source').name('拾取依据').listen().disable()
  floorControl = gui.add(options, 'floor', {'自动拾取': 0}).name('选中楼层').onChange(lock)
  gui.add(options, 'outline').name('楼层分割线').onChange(drawGuides)
  gui.add({locate}, 'locate').name('定位建筑')
  const shape = gui.addFolder('建筑与楼层')
  shape.add(options, 'base', 0, 50, 0.1).name('底高 (m)').onFinishChange(rebuild)
  shape.add(options, 'height', 2, 8, 0.1).name('层高 (m)').onFinishChange(rebuild)
  shape.add(options, 'count', 1, 20, 1).name('楼层数量').onFinishChange(rebuild)
  shape.add(options, 'padding', 0, 5, 0.1).name('轮廓外扩 (m)').onFinishChange(rebuild)
  const interaction = gui.addFolder('交互与样式')
  interaction.add(options, 'hover').name('鼠标悬停').onChange(leave)
  interaction.add(options, 'click').name('点击锁定').onChange(() => lock(0))
  interaction.add(options, 'info').name('楼层信息')
  interaction.addColor(options, 'hoverColor').name('悬停颜色').onChange(paint)
  interaction.addColor(options, 'selectedColor').name('选中颜色').onChange(paint)
  interaction.add(options, 'opacity', 0.05, 1, 0.05).name('高亮强度').onChange(paint)
  gui.add({clear: () => lock(0)}, 'clear').name('取消选中')
  gui.add({reset}, 'reset').name('重置参数')
}

onMounted(async () => {
  createPanel()
  rebuild()
  mapStore.setCurLocate(locate)
  locate()
  handler = new C.ScreenSpaceEventHandler(viewer.canvas)
  handler.setInputAction(move, C.ScreenSpaceEventType.MOUSE_MOVE)
  handler.setInputAction(({position}: C.ScreenSpaceEventHandler.PositionedEvent) => {
    if (options.click && renderer) lock(renderer.pick(position))
  }, C.ScreenSpaceEventType.LEFT_CLICK)
  viewer.canvas.addEventListener('mouseleave', leave)
  viewer.camera.moveStart.addEventListener(leave)
  try {
    const model = await C.Cesium3DTileset.fromUrl(modelUrl)
    if (disposed || viewer.isDestroyed()) {
      model.destroy()
      return
    }
    tileset = viewer.scene.primitives.add(model)
    switchMode()
  } catch (error) {
    if (!disposed) {
      status.value = '单体化初始化失败，请检查模型服务后刷新页面'
      console.error(error)
    }
  }
})

onBeforeUnmount(() => {
  disposed = true
  window.clearTimeout(timer)
  gui?.destroy()
  handler?.destroy()
  if (mapStore.curLocate === locate) mapStore.setCurLocate(null)
  renderer?.destroy()
  if (!viewer.isDestroyed()) {
    viewer.canvas.removeEventListener('mouseleave', leave)
    viewer.camera.moveStart.removeEventListener(leave)
    if (guides) viewer.scene.primitives.remove(guides)
    if (tileset) viewer.scene.primitives.remove(tileset)
  }
})
</script>

<style scoped>
.notice {
  position: fixed;
  left: 50%;
  bottom: 52px;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 10px 18px;
  background: rgba(12, 25, 40, 0.88);
  border-radius: 6px;
  color: #fff;
  font-size: 14px;
  font-variant-numeric: tabular-nums;
  pointer-events: none;
}
.notice strong { color: #17e5ff; font-size: 18px; }
.notice.locked strong { color: #ffad32; }
</style>
