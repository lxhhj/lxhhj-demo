<!--时序栅格(泄洪溃坝模拟): ArcGIS tsRaster 的 Cesium 版-->
<template>
  <div class="ts-raster-wrap">
    <Tdt_img_d/>
    <Teleport v-if="gui2Dom" :to="gui2Dom">
      <colormapping-gradient v-if="formData.colorMapping === 'gradient'" :data="curGradient"/>
      <colormapping-classbreak v-else-if="formData.colorMapping === 'class-break'" :data="curClassBreak"/>
      <colormapping-unique v-else-if="formData.colorMapping === 'unique-value'" :data="curUnique"/>
      <p v-if="error" class="ts-status ts-error" role="alert">{{ error }} <button @click="retry">重试</button></p>
      <p v-else-if="loading" class="ts-status">正在重投影瓦片…</p>
    </Teleport>
    <Teleport v-if="arrowDom" :to="arrowDom">
      <img v-show="curArrowImg" :src="curArrowImg" style="background-color: white;height:32px;display: block;"/>
    </Teleport>
    <RasterSplitDebug :debug-data="debugData" :show-tile-split="formData.showTileSplit"
                      :show-project-mesh="formData.showProjectMesh"/>
    <YbPanl v-if="timeRange" :start="timeRange.min" :end="timeRange.max" :step="sliderStep" :value="curTime"
            :format="formatTime" @change="timeChange"/>
  </div>
</template>

<script lang="ts" setup>
import * as C from 'cesium'
import GUI, {Controller} from 'lil-gui'
import {computed, markRaw, onBeforeUnmount, onMounted, reactive, ref, toRefs} from 'vue'
import {usemapStore} from '@/store/modules/cesiumLastMap'
import Tdt_img_d from '@/views/cesiumLast/component/effect/controlPanel/layerManagement/basicMap/tdt_img_d.vue'
import YbPanl from './ybPanl/index.vue'
import ColormappingGradient from './colormappingGradient.vue'
import ColormappingClassbreak from './colormappingClassbreak.vue'
import ColormappingUnique from './colormappingUnique.vue'
import RasterSplitDebug from './split-debug.vue'
import {TimeSeriesRasterLayer, type LayerDebugData} from './lib/TimeSeriesRasterLayer'
import {createSimpleRenderOpts, createVectorFieldRenderOpts, type RasterSimpleRenderOpts, type VectorFieldRenderOpts} from './lib/render-opts'
import type {AnyColorMapping} from './lib/render-opts'
import type {ClassBreakColorMapping, GradientColorMapping, UniqueValueColorMapping} from './lib/color-mapping'
import {getDataClud, getDataDam, getDataDamVectorField, getDataLake, getDataUIS, type TsRasterDataMeta} from './datas'
import arrowImg1 from '@/assets/images/tsRaster/arrow-1.svg'
import arrowImg2 from '@/assets/images/tsRaster/arrow-2.png'
import arrowImg3 from '@/assets/images/tsRaster/arrow-3.png'

// Refs
const gui2Dom = ref<HTMLElement>()
const arrowDom = ref<HTMLElement>()
const error = ref('')
const loading = ref(false)

const mapStore = usemapStore()
const viewer = mapStore.getCesiumViewer() as C.Viewer

const model = reactive({
  formData: {
    geoDataName: "",
    showGrid: false,
    opacity: 1,
    showDebugBorder: false,
    renderSampling: "linear",
    showTileSplit: false,
    showProjectMesh: false,
    colorMapping: "",
    colorSelect: "色带映射",
    arrowColor: "#000000",
    showArrow: true,
    arrow: "arrow-1",
    gap: 40,
    minSize: 20,
    maxSize: 40,
    showBackground: false,
    backgroundAlpha: 1,
  },
  curArrowImg: "",
  curTime: 0,
  timeRange: null as {min: number; max: number} | null,
  curColorMapping: null as AnyColorMapping | null,
  debugData: null as LayerDebugData | null,
})
const {formData, curArrowImg, curTime, timeRange, curColorMapping, debugData} = toRefs(model)

//地图逻辑
let layer: TimeSeriesRasterLayer, gui1: GUI, gui2: GUI, gui3: GUI
let seriesControl: Controller, colorMappingControl: Controller
let tiles: C.ImageryLayer | undefined

const currentMeta = computed(() => typelist.find((item) => item.name === model.formData.geoDataName)?.meta)
const curGradient = computed(() => model.curColorMapping?.type === 'gradient' ? model.curColorMapping : null)
const curClassBreak = computed(() => model.curColorMapping?.type === 'class-break' ? model.curColorMapping : null)
const curUnique = computed(() => model.curColorMapping?.type === 'unique-value' ? model.curColorMapping : null)
const sliderStep = computed(() => Math.max(1, (currentMeta.value?.timeStep ?? 1) / 12))

const formatTime = (value: number) => `${Math.round(value).toLocaleString()} ${currentMeta.value?.timeUnit ?? ''}`.trim()

const timeChange = (value: number, seek: boolean) => {
  model.curTime = value
  layer.setCurrentTime(value, seek)
}

const vectorOpts = () => layer.renderOpts as VectorFieldRenderOpts

const formDatachange = (k: string, v: any) => {
  switch (k) {
    case "opacity":
      layer.opacity = v
      break
    case "showDebugBorder":
      layer.showDebugBorder = v
      break
    case "colorMapping": {
      const meta = currentMeta.value
      const mapping = meta.mappings.find((i) => i.type === v)
      ;(layer.renderOpts as {colorMapping: AnyColorMapping}).colorMapping = mapping
      model.curColorMapping = mapping
      break
    }
    case "colorSelect":
      switch (v) {
        case "色带映射":
          vectorOpts().enableArrowColorMapping = true;
          colorMappingControl.setValue("gradient")
          break
        case "箭头图片":
          vectorOpts().enableArrowColorMapping = false;
          vectorOpts().arrowDefaultColor = null
          model.formData.colorMapping = ""
          model.curColorMapping = null
          break
        case "自选颜色":
          vectorOpts().enableArrowColorMapping = false;
          vectorOpts().arrowDefaultColor = model.formData.arrowColor
          model.formData.colorMapping = ""
          model.curColorMapping = null
          break
      }
      updateColorControllers()
      break
    case "arrowColor":
      vectorOpts().arrowDefaultColor = v
      break
    case "showArrow":
      vectorOpts().showArrow = v
      break
    case "arrow":
      switch (v) {
        case "arrow-1":
          model.curArrowImg = arrowImg1
          vectorOpts().arrowImg = arrowImg1
          break
        case "arrow-2":
          model.curArrowImg = arrowImg2
          vectorOpts().arrowImg = arrowImg2
          break
        case "arrow-3":
          model.curArrowImg = arrowImg3
          vectorOpts().arrowImg = arrowImg3
          break
      }
      break
    case "gap":
      vectorOpts().gap = v
      break
    case "minSize":
      if (v > model.formData.maxSize) {
        model.formData.minSize = model.formData.maxSize;
        return;
      }
      vectorOpts().arrowSize = [model.formData.minSize, model.formData.maxSize]
      break
    case "maxSize":
      if (v < model.formData.minSize) {
        model.formData.minSize = model.formData.maxSize;
        return;
      }
      vectorOpts().arrowSize = [model.formData.minSize, model.formData.maxSize]
      break
    case "showBackground":
      vectorOpts().background = v;
      break
    case "backgroundAlpha":
      vectorOpts().backgroundAlpha = v;
      break
  }
}

//按 colorSelect 显隐色带与箭头颜色控件
const updateColorControllers = () => {
  const controllers = gui2.children.filter((item): item is Controller => item instanceof Controller)
  const mapping = controllers.find(controller => controller.property === "colorMapping")
  const color = controllers.find(controller => controller.property === "arrowColor")
  if (model.formData.colorSelect === "色带映射") {
    mapping?.show()
    color?.hide()
  } else if (model.formData.colorSelect === "箭头图片") {
    mapping?.hide()
    color?.hide()
  } else {
    mapping?.hide()
    color?.show()
  }
}

//ArcGIS 比例尺 -> 每像素地面米数(96dpi), 换算成以中心点为中心的矩形
const locateTo = (meta: TsRasterDataMeta) => {
  if (meta.extent) {
    const {west, south, east, north} = meta.extent
    viewer.camera.setView({destination: C.Rectangle.fromDegrees(west, south, east, north)})
    return
  }
  const [lng, lat] = meta.center
  const metersPerPixel = meta.scale * 0.000264583333333333
  const width = metersPerPixel * (viewer.canvas.clientWidth || 1900)
  const height = metersPerPixel * (viewer.canvas.clientHeight || 950)
  const metersPerDegree = 111319.49079327358
  viewer.camera.setView({
    destination: C.Rectangle.fromDegrees(
      lng - width / 2 / (metersPerDegree * Math.cos(C.Math.toRadians(lat))),
      lat - height / 2 / metersPerDegree,
      lng + width / 2 / (metersPerDegree * Math.cos(C.Math.toRadians(lat))),
      lat + height / 2 / metersPerDegree
    )
  })
}

const handleSelectData = (name: string) => {
  const meta = typelist.find((item) => item.name === name).meta
  error.value = ''
  loading.value = true
  locateTo(meta)
  // 右下角"全图"跳转到当前数据源的范围
  mapStore.setCurLocate(() => locateTo(meta))
  layer.source = meta.source

  model.curTime = meta.timeRange.min
  layer.curTime = meta.timeRange.min
  model.timeRange = {...meta.timeRange}
  //色带映射与采样方式在绘制时实时生效, 切换色带无需重新投影瓦片
  switch (meta.source.type) {
    case "simple":
      layer.renderOpts = createSimpleRenderOpts({
        colorMapping: meta.mappings[0],
        renderSampling: "linear",
      })
      break
    case "vector-field":
      layer.renderOpts = createVectorFieldRenderOpts({
        gap: model.formData.gap,
        arrowImg: model.curArrowImg || arrowImg1,
        valueRange: [0, 10],
        colorMapping: meta.mappings[0] as VectorFieldRenderOpts["colorMapping"],
        arrowSize: [model.formData.minSize, model.formData.maxSize],
        showArrow: model.formData.showArrow,
        background: model.formData.showBackground,
        backgroundAlpha: model.formData.backgroundAlpha,
        enableArrowColorMapping: model.formData.colorSelect === "色带映射",
        arrowDefaultColor: model.formData.colorSelect === "自选颜色" ? model.formData.arrowColor : null,
      })
      break
  }
  const mappingTypes = meta.mappings.map((i) => i.type)
  colorMappingControl.options(mappingTypes)
  colorMappingControl.setValue(mappingTypes[0])
  formDatachange("colorMapping", mappingTypes[0])
}

const retry = () => {
  const meta = currentMeta.value
  if (meta) handleSelectData(model.formData.geoDataName)
}

// lil-gui逻辑(沿用原版右上角面板)
const initGui = () => {
  gui1 = new GUI({title: "Controls"});
  gui1.add(model.formData, "showGrid").name("showGrid").onChange(showGrid => {
    //瓦片分割线: 同时显示边界与 Level/X/Y 编号
    if (!tiles) {
      tiles = viewer.imageryLayers.addImageryProvider(new C.TileCoordinatesImageryProvider({
        tilingScheme: new C.WebMercatorTilingScheme(),
        color: C.Color.WHITE
      }))
    }
    tiles.show = showGrid
  });
  seriesControl = gui1.add(model.formData, "geoDataName", typelist.map((item) => item.name)).name("数据源").onChange(name => {
    gui2.title(name)
    gui2.show()
    handleSelectData(name)
    //仅显示当前数据源涉及的控件
    const series = typelist.find((item) => item.name === name).series
    const controllers = gui2.children.filter((item): item is Controller => item instanceof Controller)
    controllers.forEach(controller => controller.hide())
    controllers.forEach(controller => series.includes(String(controller.property)) && controller.show())
    updateColorControllers()
    name === "溃坝流场模拟(1298x927)" ? gui3.show() : gui3.hide()
  })
  gui2 = gui1.addFolder("图层渲染控制");
  gui2.hide()
  gui2Dom.value = gui2.$children
  gui2.add(model.formData, "showDebugBorder").onChange(showDebugBorder => formDatachange("showDebugBorder", showDebugBorder))
  gui2.add(model.formData, "showTileSplit").onChange(showTileSplit => formDatachange("showTileSplit", showTileSplit))
  gui2.add(model.formData, "showProjectMesh").onChange(showProjectMesh => formDatachange("showProjectMesh", showProjectMesh))
  gui2.add(model.formData, "renderSampling", ["nearest", "linear"]).onChange(renderSampling => {
    (layer.renderOpts as RasterSimpleRenderOpts).renderSampling = renderSampling
  })
  gui2.add(model.formData, "showArrow").onChange(showArrow => formDatachange("showArrow", showArrow))
  const arrowGui = gui2.add(model.formData, 'arrow', ['arrow-1', 'arrow-2', 'arrow-3']).onChange(arrow => formDatachange("arrow", arrow));
  arrowDom.value = arrowGui.domElement
  model.curArrowImg = arrowImg1
  gui2.add(model.formData, "gap", 10, 100, 1).onChange(gap => formDatachange("gap", gap));
  gui2.add(model.formData, 'minSize', 10, 100, 1).onChange(minSize => formDatachange("minSize", minSize));
  gui2.add(model.formData, 'maxSize', 10, 100, 1).onChange(maxSize => formDatachange("maxSize", maxSize));
  gui2.add(model.formData, "opacity", 0, 1, 0.01).onChange(opacity => formDatachange("opacity", opacity));
  gui2.add(model.formData, 'colorSelect', ['色带映射', '箭头图片', '自选颜色']).onChange(colorSelect => formDatachange("colorSelect", colorSelect))
  colorMappingControl = gui2.add(model.formData, "colorMapping", ["gradient", "class-break"]).onChange(colorMapping => formDatachange("colorMapping", colorMapping))
  gui2.addColor(model.formData, 'arrowColor').onChange(arrowColor => formDatachange("arrowColor", arrowColor));
  gui3 = gui1.addFolder("background");
  gui3.add(model.formData, 'showBackground').onChange(showBackground => formDatachange("showBackground", showBackground));
  gui3.add(model.formData, 'backgroundAlpha', 0, 1, 0.01).onChange(backgroundAlpha => formDatachange("backgroundAlpha", backgroundAlpha));
  gui3.hide()
}

const typelist: {name: string; meta: TsRasterDataMeta; series: string[]}[] = [
  {
    name: "湖泊COD扩散(675x731)",
    meta: getDataLake(),
    series: ["opacity", "showDebugBorder", "renderSampling", "showTileSplit", "showProjectMesh", "colorMapping"],
  },
  {
    name: "溃坝水位模拟(1298x927)",
    meta: getDataDam(),
    series: ["opacity", "showDebugBorder", "renderSampling", "showTileSplit", "showProjectMesh", "colorMapping"],
  },
  {
    name: "溃坝流场模拟(1298x927)",
    meta: getDataDamVectorField(),
    series: ["opacity", "showArrow", "arrow", "gap", "minSize", "maxSize", "colorSelect", "colorMapping"],
  },
  {
    name: "土地分类模拟(3502x1832)",
    meta: getDataClud(),
    series: ["opacity", "showDebugBorder", "renderSampling", "showTileSplit", "showProjectMesh", "colorMapping"],
  },
  {
    name: "UIS(15814x7114)",
    meta: getDataUIS(),
    series: ["opacity", "showDebugBorder", "renderSampling", "showTileSplit", "showProjectMesh", "colorMapping"],
  },
]

onMounted(() => {
  initGui()
  layer = new TimeSeriesRasterLayer(viewer)
  //收集重投影切片信息, 供 showTileSplit / showProjectMesh 调试显示
  layer.debug = true
  layer.onError = message => {
    error.value = message
    loading.value = false
  }
  layer.onLoaded = () => {
    loading.value = false
  }
  layer.onDebugData = data => {
    model.debugData = data ? markRaw(data) : null
  }
  viewer.scene.primitives.add(layer)
  //默认打开第一个数据源
  seriesControl.setValue(typelist[0].name)
})

onBeforeUnmount(() => {
  mapStore.setCurLocate(null)
  gui1?.destroy()
  model.timeRange = null
  if (!viewer.isDestroyed()) {
    if (layer) viewer.scene.primitives.remove(layer)
    if (tiles) viewer.imageryLayers.remove(tiles, true)
    viewer.scene.requestRender()
  }
})
</script>

<style lang="scss" scoped>
.ts-status {
  padding: 0 20px 8px;
  margin: 0;
  font-size: 12px;
  color: #ffdb93;
  overflow-wrap: anywhere;

  button {
    margin-left: 6px;
  }
}

.ts-error {
  color: #ff8a80;
}
</style>
