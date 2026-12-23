<template>
  <Tdt_img_d/>
  <Teleport v-if="panel" :to="panel">
    <p v-if="error" class="status" role="alert">{{ error }}</p>
    <p v-else-if="loading" class="status">正在读取下垫面数据…</p>
    <ul class="legend" aria-label="下垫面分类">
      <li v-for="item in LANDCOVER_CLASSES" :key="item.value">
        <span :style="{backgroundColor: item.color}"/>{{ item.label }}
      </li>
    </ul>
  </Teleport>
</template>

<script setup lang="ts">
import * as C from 'cesium'
import GUI from 'lil-gui'
import {onMounted, onBeforeUnmount, ref} from 'vue'
import {usemapStore} from '@/store/modules/cesiumLastMap'
import Tdt_img_d from '@/views/cesiumLast/component/effect/controlPanel/layerManagement/basicMap/tdt_img_d.vue'
import {LANDCOVER_CLASSES, LandcoverProvider} from './landcoverLayer'

const mapStore = usemapStore()
const viewer = mapStore.getCesiumViewer() as C.Viewer
const panel = ref<HTMLElement>()
const loading = ref(true)
const error = ref('')
const controller = new AbortController()
const settings = {show: true, opacity: 100}
let gui: GUI
let layer: C.ImageryLayer | undefined
let removeListener: (() => void) | undefined

function updateLayer() {
  if (!layer) return
  layer.show = settings.show
  layer.alpha = settings.opacity / 100
  viewer.scene.requestRender()
}

onMounted(async () => {
  gui = new GUI({title: '下垫面(MVT)'})
  gui.add(settings, 'show').name('显示图层').onChange(updateLayer)
  gui.add(settings, 'opacity', 0, 100, 1).name('不透明度 (%)').onChange(updateLayer)
  panel.value = gui.$children
  try {
    const provider = await LandcoverProvider.create(controller.signal)
    if (controller.signal.aborted || viewer.isDestroyed()) return
    removeListener = provider.errorEvent.addEventListener((e: C.TileProviderError) => {
      error.value = '部分瓦片加载失败，请检查网络后重新进入页面。'
      console.error(e.message)
    })
    layer = viewer.imageryLayers.addImageryProvider(provider as C.ImageryProvider)
    updateLayer()
    const locate = () => viewer.camera.setView({destination: provider.rectangle})
    mapStore.setCurLocate(locate)
    locate()
  } catch (e) {
    if (controller.signal.aborted) return
    error.value = '无法读取下垫面数据，请检查数据文件后重新进入页面。'
    console.error(e)
  } finally {
    loading.value = false
  }
})

onBeforeUnmount(() => {
  mapStore.setCurLocate(null)
  removeListener?.()
  controller.abort()
  gui?.destroy()
  if (layer && !viewer.isDestroyed()) {
    viewer.imageryLayers.remove(layer, true)
    viewer.scene.requestRender()
  }
})
</script>

<style scoped>
.legend, .status { margin: 0; padding: 8px 10px; font-size: 13px; }
.legend li { display: flex; align-items: center; gap: 9px; line-height: 24px; }
.legend span { width: 22px; height: 12px; border: 1px solid #ffffff55; }
.status { color: #ffda91; line-height: 1.5; }
</style>
