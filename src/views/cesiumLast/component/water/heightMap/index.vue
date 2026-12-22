<!--高度图-->
<template>
  <div class="heightMap-wrap">
    <!-- 默认加载天地图-->
    <Tdt_img_d/>
  </div>
</template>

<script lang="ts" setup>
import {usemapStore} from "@/store/modules/cesiumLastMap";
import * as Cesium from "cesium";
import {createWorldTerrainAsync} from "cesium";
import {ElMessage} from "element-plus";
import GUI from "lil-gui";
import {onMounted, onBeforeUnmount} from "vue";
import {FluidRenderer} from "./fluidDemo"
import {createParams, DEFAULT_CENTER, DEFAULT_DEPTH_RATIO, PARAM_GROUPS, TOP_CONTROLS} from "./params"
import type {ParamControl} from "./params"
// Component
import Tdt_img_d from "@/views/cesiumLast/component/effect/controlPanel/layerManagement/basicMap/tdt_img_d.vue"

const mapStore = usemapStore()
onMounted(() => {
  initGui()
  setSunHour(params.sunHour)
  window.addEventListener("keydown", onKeyDown)
  handler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
  handler.setInputAction(onMouseClick, Cesium.ScreenSpaceEventType.LEFT_CLICK);
  createWorldTerrainAsync().then(terrain => {
    if (isMounted) viewer.terrainProvider = terrain
    terrainReady = true
  }).catch(error => {
    terrainFailed = true
    console.error("加载地形失败", error);
  });
  // 进入页面直接在默认区域生成水体，不用操作就能看到效果
  captureAt(...DEFAULT_CENTER)
})

onBeforeUnmount(() => {
  isMounted = false
  removeResolutionGuard?.()
  mapStore.setCurLocate(null)
  window.removeEventListener("keydown", onKeyDown)
  endPick()
  waterFluid?.destroy()
  waterFluid = undefined
  gui.destroy()
  handler.destroy()
  restoreSceneState()
})
// lil-gui逻辑
let gui, depthControl, sourceControl
const params = createParams()
const actions = {
  // 进入选点状态，下一次点击地图在该处重新生成水体
  pickArea: () => beginPick(),
  // 重置模拟，按当前水深重新填充
  reset: () => waterFluid?.reset(),
  // 清除点状水源
  clearSource: () => waterFluid?.clearSource()
}
const initGui = () => {
  gui = new GUI({title: "height-map"});
  gui.add(actions, "pickArea").name("点击地图选点")
  TOP_CONTROLS.forEach(control => addControl(gui, control))
  PARAM_GROUPS.forEach(group => {
    const folder = gui.addFolder(group.title)
    if (!group.open) folder.close()
    group.controls.forEach(control => addControl(folder, control))
  })
  gui.add(display, "guard").name("高分辨率保护").onChange(toggleResolutionGuard)
}
// 按声明表添加控件，参数对象被渲染器直接读取，改动即时生效
const addControl = (parent, control: ParamControl) => {
  if (control.action) {
    parent.add(actions, control.action).name(control.label)
    return
  }
  const controller = control.color
    ? parent.addColor(params, control.key)
    : parent.add(params, control.key, control.min, control.max, control.step)
  controller.name(control.label)
  if (control.decimals !== undefined) controller.decimals(control.decimals)
  if (control.finish) controller.onFinishChange(value => onParamChange(control.key, value))
  else controller.onChange(value => onParamChange(control.key, value))
  if (control.key === "waterDepth") depthControl = controller
  if (control.key === "setSource") sourceControl = controller
}

// 需要额外处理的参数
const onParamChange = (key, value) => {
  switch (key) {
    case "waterDepth":
      waterFluid?.setWaterDepth(value)
      break
    case "extentKm":
      // 范围边长改变后，在当前中心重新生成
      if (waterFluid) captureAt(...waterFluid.config.lonLat)
      break
    case "showBox":
      waterFluid?.setShowBox(value)
      break
    case "sunHour":
      setSunHour(value)
      break
  }
}

// 光照时间(本地小时)，决定场景的太阳方向
const setSunHour = (hour) => {
  const minutes = Math.round(hour * 60)
  viewer.clock.currentTime = Cesium.JulianDate.fromDate(
    new Date(2024, 11, 29, Math.floor(minutes / 60), minutes % 60, 0))
}

// 地图逻辑
const viewer = mapStore.getCesiumViewer()
let waterFluid: FluidRenderer | undefined, handler;
let terrainReady = false, terrainFailed = false, isMounted = true, captureId = 0, sceneState;

// 进入时保存共享 viewer 的状态，离开时恢复，避免影响其他页面
const saveSceneState = () => {
  sceneState = {
    shadows: viewer.shadows,
    msaaSamples: viewer.scene.msaaSamples,
    logarithmicDepthBuffer: viewer.scene.logarithmicDepthBuffer,
    highDynamicRange: viewer.scene.highDynamicRange,
    debugShowFramesPerSecond: viewer.scene.debugShowFramesPerSecond,
    depthTestAgainstTerrain: viewer.scene.globe.depthTestAgainstTerrain,
    resolutionScale: viewer.resolutionScale,
    time: Cesium.JulianDate.clone(viewer.clock.currentTime)
  }
}
const restoreSceneState = () => {
  viewer.shadows = sceneState.shadows
  viewer.scene.msaaSamples = sceneState.msaaSamples
  viewer.scene.logarithmicDepthBuffer = sceneState.logarithmicDepthBuffer
  viewer.scene.highDynamicRange = sceneState.highDynamicRange
  viewer.scene.debugShowFramesPerSecond = sceneState.debugShowFramesPerSecond
  viewer.scene.globe.depthTestAgainstTerrain = sceneState.depthTestAgainstTerrain
  viewer.resolutionScale = sceneState.resolutionScale
  viewer.clock.currentTime = sceneState.time
}

// 配置（须先保存再修改，否则保存到的是本页面改过的值）
saveSceneState()
viewer.shadows = true; // 开启阴影
viewer.resolutionScale = 1.0; // 分辨率
viewer.scene.msaaSamples = 4; // msaa
viewer.scene.globe.depthTestAgainstTerrain = true; // 深度测试
viewer.scene.logarithmicDepthBuffer = true; // log深度
viewer.scene.highDynamicRange = true;
viewer.scene.debugShowFramesPerSecond = true;

// 选点状态：为 true 时下一次点击地图在该处重新生成水体，Esc 取消
let picking = false
const beginPick = () => {
  picking = true
  viewer.container.style.cursor = "crosshair"
  ElMessage.info("请在地图上点击要生成水体的位置（Esc 取消）")
}
const endPick = () => {
  picking = false
  viewer.container.style.cursor = ""
}
const onKeyDown = (event) => {
  if (event.key === "Escape") endPick()
}

const onMouseClick = (movement) => {
  const cartesian = viewer.scene.pickPosition(movement.position);
  if (!Cesium.defined(cartesian)) return
  // 勾选"点击设置水源"时，本次点击用于放置水源
  if (params.setSource) {
    params.setSource = false
    sourceControl.updateDisplay()
    if (waterFluid) {
      const [u, v] = worldToUv(cartesian)
      waterFluid.setSource(u, v)
    }
    return
  }
  if (!picking) return
  endPick()
  const cartographic = Cesium.Cartographic.fromCartesian(cartesian);
  captureAt(Cesium.Math.toDegrees(cartographic.longitude), Cesium.Math.toDegrees(cartographic.latitude))
}

// 在指定位置生成水体：先飞到俯视视角，地形瓦片加载完成后再捕抓高度图
const captureAt = (lon, lat) => {
  const id = ++captureId
  const extent = params.extentKm * 1000
  viewer.camera.flyTo({
    ...topDownView(lon, lat, extent),
    duration: 3, // 飞行时间（秒）
    complete: () => createWaterFluid(lon, lat, extent, id)
  })
}

// 范围框的俯视视角：保证范围框完整落入相机视锥
const topDownView = (lon, lat, extent) => ({
  destination: Cesium.Cartesian3.fromDegrees(lon, lat, getTopDownAltitude(extent)),
  orientation: {
    heading: Cesium.Math.toRadians(0), // 朝向
    pitch: Cesium.Math.toRadians(-90), // 俯视
    roll: 0
  }
})
const getTopDownAltitude = (extent) => {
  const canvas = viewer.scene.canvas
  const aspect = canvas.clientWidth / Math.max(canvas.clientHeight, 1)
  // fov 为弧度，宽大于高时是水平视场角，否则为垂直视场角
  const tanHalfFov = Math.tan((viewer.camera.frustum.fov ?? Cesium.Math.toRadians(60)) / 2)
  const tanHalfVertical = aspect >= 1 ? tanHalfFov / aspect : tanHalfFov
  return (extent / 2) * 1.2 / tanHalfVertical
}

// 等地形瓦片加载完成后再创建水体，避免捕抓到低精度的地形
const createWaterFluid = async (lon, lat, extent, id) => {
  await waitForTerrain(8000)
  if (!isMounted || id !== captureId) return
  waterFluid?.destroy()
  waterFluid = new FluidRenderer(viewer, {
    lonLat: [lon, lat],
    width: 1024, // 纹理尺寸
    height: 1024,
    extent: extent, // 范围边长(米)，高度范围按地形自动拟合
    params
  });
  // 水深滑块的范围跟随地形起伏，默认淹没两成的起伏
  const relief = waterFluid.relief
  depthControl.max(Math.ceil(relief))
  waterFluid.setWaterDepth(Math.round(relief * DEFAULT_DEPTH_RATIO))
  depthControl.updateDisplay()
  // 右下角"全图"跳回本次生成范围的俯视视角
  mapStore.setCurLocate(() => viewer.camera.setView(topDownView(lon, lat, extent)))
}

// 地形服务未就绪时最多等 30 秒；就绪后可见瓦片最多再等 timeout 毫秒
const waitForTerrain = (timeout) => new Promise<void>(resolve => {
  const start = performance.now()
  const check = () => {
    if (!isMounted) return resolve()
    const providerReady = terrainReady || terrainFailed
    const loaded = providerReady && viewer.scene.globe.tilesLoaded
    const elapsed = performance.now() - start
    if (loaded || (providerReady && elapsed > timeout) || elapsed > 30000) resolve()
    else requestAnimationFrame(check)
  }
  check()
})
// 世界坐标转范围框内的归一化 uv（u 向东，v 向南）
const worldToUv = (cartesian) => {
  const inverseEnu = Cesium.Matrix4.inverse(
    Cesium.Transforms.eastNorthUpToFixedFrame(
      Cesium.Cartesian3.fromDegrees(...waterFluid.config.lonLat, 0)),
    new Cesium.Matrix4())
  const local = Cesium.Matrix4.multiplyByPoint(inverseEnu, cartesian, new Cesium.Cartesian3())
  const extent = waterFluid.config.extent
  return [local.x / extent + 0.5, 0.5 - local.y / extent]
}

// 只限制屏幕绘制预算，不改变高度图、模拟纹理或步数。
const display = {guard: false}
let removeResolutionGuard: (() => void) | undefined
const fitResolution = () => {
  const {clientWidth, clientHeight} = viewer.scene.canvas
  const ratio = viewer.useBrowserRecommendedResolution ? 1 : window.devicePixelRatio || 1
  const pixels = clientWidth * clientHeight * ratio ** 2
  const scale = pixels > 0 ? Math.min(1, Math.sqrt(1920 * 1080 / pixels)) : 1
  if (viewer.resolutionScale !== scale) viewer.resolutionScale = scale
}
const toggleResolutionGuard = (enabled: boolean) => {
  removeResolutionGuard?.()
  removeResolutionGuard = undefined
  if (enabled) {
    fitResolution()
    removeResolutionGuard = viewer.scene.preUpdate.addEventListener(fitResolution)
  } else {
    viewer.resolutionScale = 1
  }
}
</script>

<style lang="scss" scoped>
.heightMap-wrap {

}
</style>
