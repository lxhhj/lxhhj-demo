<!--重投影切片调试: 列出baseLevel瓦片, 点击查看原始三角网(红)与裁剪后三角网(青); 可叠加整体投影三角网-->
<template>
  <div class="raster-split-debug-wrap" v-show="showTileSplit">
    <div v-for="item in tileSplits" :key="item.id" @click="itemClick(item)"
         :class="[curId === item.id ? 'is-active' : null, 'tile-item']">
      {{ item.id }}
    </div>
  </div>
</template>

<script lang="ts" setup>
import {onBeforeUnmount, ref, watch} from 'vue'
import * as C from 'cesium'
import {usemapStore} from '@/store/modules/cesiumLastMap'
import {mercatorToLonLat} from './lib/crs'
import type {LayerDebugData} from './lib/TimeSeriesRasterLayer'
import type {TileSplitItem} from './lib/raster-messages'

// Props
const props = defineProps<{
  debugData: LayerDebugData | null;
  showTileSplit: boolean;
  showProjectMesh: boolean;
}>();

const viewer = usemapStore().getCesiumViewer() as C.Viewer
const tileSplits = ref<TileSplitItem[]>([])
const curId = ref('')

//切片坐标在目标(Web墨卡托)坐标系下; 抬高2米避免与球面重合
const HEIGHT = 2
const toPosition = ([x, y]: number[]) => {
  const [lon, lat] = mercatorToLonLat(x, y)
  return C.Cartesian3.fromRadians(lon, lat, HEIGHT)
}
//removeAll 会连带销毁折线的 material, 因此每次添加都新建, 不能共用
const red = () => C.Material.fromType('Color', {color: C.Color.RED})
const cyan = () => C.Material.fromType('Color', {color: C.Color.CYAN})
const gray = () => C.Material.fromType('Color', {color: C.Color.fromCssColorString('#ff00ff').withAlpha(0.8)})

const tileSplitLayer = viewer.scene.primitives.add(new C.PolylineCollection())
const projectMeshLayer = viewer.scene.primitives.add(new C.PolylineCollection())
projectMeshLayer.show = props.showProjectMesh

watch(() => props.showProjectMesh, show => {
  projectMeshLayer.show = show
})

watch(() => props.debugData, data => {
  tileSplitLayer.removeAll()
  projectMeshLayer.removeAll()
  curId.value = ''
  tileSplits.value = data?.tileSplit ?? []
  const mesh = data?.projectData
  if (!mesh) return
  //三角网的每条边只画一次
  const seen = new Set<string>()
  mesh.trigs.forEach(trig => {
    for (let k = 0; k < 3; k++) {
      const a = trig[k], b = trig[(k + 1) % 3]
      const key = a < b ? `${a}-${b}` : `${b}-${a}`
      if (seen.has(key)) continue
      seen.add(key)
      projectMeshLayer.add({positions: [toPosition(mesh.projected[a]), toPosition(mesh.projected[b])], width: 2, material: gray()})
    }
  })
  viewer.scene.requestRender()
}, {immediate: true})

const itemClick = (row: TileSplitItem) => {
  curId.value = row.id
  tileSplitLayer.removeAll()
  const {raw, optimize} = row.debugData ?? {}
  raw?.forEach(trig => tileSplitLayer.add({positions: trig.map(toPosition), width: 1, material: red()}))
  optimize?.forEach(trig => tileSplitLayer.add({positions: trig.map(toPosition), width: 2, material: cyan()}))
  viewer.scene.requestRender()
}

onBeforeUnmount(() => {
  if (viewer.isDestroyed()) return
  viewer.scene.primitives.remove(projectMeshLayer)
  viewer.scene.primitives.remove(tileSplitLayer)
})
</script>

<style lang="scss" scoped>
.raster-split-debug-wrap {
  position: fixed;
  right: 315px;
  top: 25px;
  padding: 10px;
  height: auto;
  max-height: 500px;
  background-color: bisque;
  color: black;
  pointer-events: auto;
  overflow: auto;

  .tile-item {
    cursor: default;

    &.is-active {
      background-color: blueviolet;
    }
  }
}
</style>
