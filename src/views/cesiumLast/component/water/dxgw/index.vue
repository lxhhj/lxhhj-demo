<template>
  <div>
    <Tdt_img_d/>
    <Teleport to="body">
      <div v-show="label" ref="popup" class="network-popup" role="tooltip">{{ label }}</div>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import {onBeforeUnmount, onMounted, ref} from 'vue'
import * as C from 'cesium'
import GUI from 'lil-gui'
import {usemapStore} from '@/store/modules/cesiumLastMap'
import Tdt_img_d from '@/views/cesiumLast/component/effect/controlPanel/layerManagement/basicMap/tdt_img_d.vue'
import {createNetwork} from './network'

const mapStore = usemapStore()
const viewer = mapStore.getCesiumViewer() as C.Viewer
const {nodes, lines, extent, highlight} = createNetwork()
const popup = ref<HTMLElement>()
const label = ref('')
const settings = {nodes: true, lines: true, hover: true}
let gui: GUI
let handler: C.ScreenSpaceEventHandler
let disposed = false
let selected: C.Entity | undefined
let removeRender: (() => void) | undefined
let timer: number | undefined
const cursor = new C.Cartesian2()

function locate() {
  clearHover()
  viewer.camera.setView({destination: extent})
}

function detailView() {
  clearHover()
  // 以本地数据的第一座井为中心，近景便于区分井和管段。
  const position = nodes.entities.values[0].position!.getValue(viewer.clock.currentTime)!
  const center = C.Cartographic.fromCartesian(position)
  viewer.camera.setView({destination: C.Cartesian3.fromRadians(center.longitude, center.latitude, 2200)})
}

function positionPopup() {
  if (!selected || !popup.value) return
  const anchor = selected.position?.getValue(viewer.clock.currentTime)
  const point = anchor && C.SceneTransforms.worldToWindowCoordinates(viewer.scene, anchor)
  const rect = viewer.canvas.getBoundingClientRect()
  if (!point || point.x < 0 || point.y < 0 || point.x > rect.width || point.y > rect.height) {
    clearHover()
    return
  }
  popup.value.style.left = `${rect.left + point.x}px`
  popup.value.style.top = `${rect.top + point.y - 32}px`
}

function select(entity?: C.Entity) {
  const current = highlight(entity)
  if (current === selected) return
  selected = current
  label.value = current ? `${current.billboard ? '检查井' : '管道'}：${current.name}` : ''
  if (current) {
    removeRender ??= viewer.scene.postRender.addEventListener(positionPopup)
    positionPopup()
  } else {
    removeRender?.()
    removeRender = undefined
  }
  if (!viewer.isDestroyed()) viewer.scene.requestRender()
}

function clearHover() {
  window.clearTimeout(timer)
  timer = undefined
  select()
}

function move({endPosition}: C.ScreenSpaceEventHandler.MotionEvent) {
  if (!settings.hover || (!nodes.show && !lines.show)) return
  // 只拾取最后一次移动的位置，离开画布或切换图层时取消待执行任务。
  C.Cartesian2.clone(endPosition, cursor)
  if (timer !== undefined) return
  timer = window.setTimeout(() => {
    timer = undefined
    const entity = viewer.scene.pick(cursor)?.id
    const source = entity?.entityCollection?.owner
    select((source === nodes || source === lines) && source.show ? entity : undefined)
  }, 50)
}

function updateLayers() {
  clearHover()
  nodes.show = settings.nodes
  lines.show = settings.lines
  viewer.scene.requestRender()
}

onMounted(async () => {
  gui = new GUI({title: '地下管网'})
  gui.add(settings, 'nodes').name('检查井').onChange(updateLayers)
  gui.add(settings, 'lines').name('管道').onChange(updateLayers)
  gui.add(settings, 'hover').name('悬停高亮').onChange(clearHover)
  gui.add({detailView}, 'detailView').name('局部查看')
  gui.add({locate}, 'locate').name('管网全图')
  handler = new C.ScreenSpaceEventHandler(viewer.canvas)
  handler.setInputAction(move, C.ScreenSpaceEventType.MOUSE_MOVE)
  viewer.canvas.addEventListener('mouseleave', clearHover)
  mapStore.setCurLocate(locate)
  detailView()
  await Promise.all([viewer.dataSources.add(lines), viewer.dataSources.add(nodes)])
  if (disposed && !viewer.isDestroyed()) removeLayers()
})

function removeLayers() {
  viewer.dataSources.remove(nodes, true)
  viewer.dataSources.remove(lines, true)
}

onBeforeUnmount(() => {
  disposed = true
  clearHover()
  handler?.destroy()
  gui?.destroy()
  if (mapStore.curLocate === locate) mapStore.setCurLocate(null)
  if (!viewer.isDestroyed()) {
    viewer.canvas.removeEventListener('mouseleave', clearHover)
    removeLayers()
  }
})
</script>

<style scoped>
.network-popup {
  position: fixed;
  transform: translate(-50%, -100%);
  padding: 7px 15px;
  color: white;
  font-size: 14px;
  white-space: nowrap;
  background: rgba(5, 9, 9, 0.6);
  border-radius: 4px;
  pointer-events: none;
  user-select: none;
  z-index: 1;
}
.network-popup::after {
  content: '';
  position: absolute;
  left: 50%;
  top: 100%;
  transform: translateX(-50%);
  border: 12px solid transparent;
  border-top: 10px solid rgba(0, 0, 0, 0.7);
}
</style>
