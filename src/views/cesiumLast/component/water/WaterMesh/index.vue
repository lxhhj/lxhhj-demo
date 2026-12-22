<template>
  <div class="mesh-water-container">
    <!-- 时间播放条 -->
    <yb-panl v-if="ready" :selTimeRang="selTimeRang" :defaultStartTime="startTime"
             timeType="s" :step="stepMs" :timeOffset="baseTs" showRefresh
             :defaultRange="panelRangeHours"
             @timeChange="timeChange" @refresh="onRefresh"/>

    <!-- 图例(右下) -->
    <div class="legend" v-if="ready">
      <div class="legend-title">{{ legendTitle }}</div>
      <div class="legend-main">
        <div class="bar" :class="{diverging: isDiverging}"></div>
        <div class="legend-labels">
          <span>{{ legendMax }}</span>
          <span>{{ legendMin }}</span>
        </div>
      </div>
    </div>

    <div class="loading" v-if="!ready">{{ loadError ? `加载失败：${loadError}` : "加载中…" }}</div>
    <div class="warn-tip" v-if="warn">{{ warn }}</div>

    <Tdt_img_d/>
  </div>
</template>

<script setup lang="ts">
import * as Cesium from "cesium";
import {computed, nextTick, onBeforeUnmount, onMounted, reactive, ref} from "vue";
import GUI from "lil-gui";
import {usemapStore} from "@/store/modules/cesiumLastMap";
import {useprolusionStore} from "@/store/modules/prolusion";
import YbPanl from "../twoWater/ybPanl.vue";
import Tdt_img_d from "@/views/cesiumLast/component/effect/controlPanel/layerManagement/basicMap/tdt_img_d.vue";
import {
    loadMeshData,
    FrameStore,
    computeSeedUV,
    variableDisplayRange,
    type LoadedMeshData,
    type MeshMeta,
} from "./lib/mesh-data";
import {MeshLayer, type MeshDisplayMode} from "./lib/mesh-layer";
import {MeshParticleFlow} from "./lib/mesh-particle";

const mapStore = usemapStore();
const prolusionStore = useprolusionStore();
const viewer = mapStore.getCesiumViewer();

const ready = ref(false);
const loadError = ref("");
const warn = ref("");
const mode = ref<MeshDisplayMode>("H");
const opacity = ref(0.85);
const showGrid = ref(true);

/** 面板播放节奏: 1h/帧, 每 200ms 推进一帧 */
const PLAY_BACK_MESH = {advanceMs: 3600 * 1e3, baseIntervalMs: 200};

let meshData: LoadedMeshData | null = null;
let frameStore: FrameStore | null = null;
let meshLayer: MeshLayer | null = null;
let particleFlow: MeshParticleFlow | null = null;
let gui: GUI | null = null;
let particleFolder: GUI | null = null;
let particleCount = 65536;
let showArrows = true;
let curTime = 0; // 数据相对秒

const PARTICLE_DEFAULT = {
    advect: 2.5,
    fade: 0.93,
    life: 6,
    dropRate: 0.02,
    brightness: 1.0,
    pointSize: 1.0,
    blendMode: "normal" as "add" | "alpha" | "normal",
};
let particleParam = {...PARTICLE_DEFAULT};

const meshMetaRef = ref<MeshMeta | null>(null);

/** 时间轴(毫秒, 相对首帧 00:00) */
const stepMs = 3600 * 1e3;
const baseTs = computed(() => {
    const s = meshMetaRef.value?.startTime;
    if (s) {
        const t = new Date(s).getTime();
        if (Number.isFinite(t)) return t;
    }
    return new Date().setHours(0, 0, 0, 0);
});
const selTimeRang = computed(() => {
    const m = meshMetaRef.value;
    if (!m || !m.times.length) return {start: 0, end: 0};
    return {start: m.times[0] * 1000, end: m.times[m.times.length - 1] * 1000};
});
const startTime = computed(() => {
    const m = meshMetaRef.value;
    if (!m) return 0;
    const idx = Math.min(Math.max(m.firstValidFrame ?? 0, 0), m.times.length - 1);
    return Math.round(m.times[idx] * 1000);
});
/** 默认起播时刻(秒): 湿区最大的帧(洪峰), 避免开场落在只有零星湿点的初始帧 */
const defaultPlaySec = computed(() => {
    const m = meshMetaRef.value;
    if (!m || !m.frames.length) return 0;
    let peak = 0, maxWet = -1;
    for (let i = 0; i < m.frames.length; i++) {
        if (m.frames[i].wetCount > maxWet) { maxWet = m.frames[i].wetCount; peak = i; }
    }
    return m.times[peak] ?? 0;
});
const panelRangeHours = computed(() => {
    const r = selTimeRang.value;
    return Math.max(1, Math.ceil((r.end - r.start) / (60 * 60 * 1e3)));
});

// ---- 图例 / 范围 ----
const curRange = computed(() => {
    const m = meshMetaRef.value;
    if (!m) return {min: 0, max: 1, diverging: false};
    if (mode.value === "particle") return {min: 0, max: m.ranges.Vel?.p95 ?? 1.5, diverging: false};
    return variableDisplayRange(m, mode.value);
});
const isDiverging = computed(() => curRange.value.diverging);

const VAR_TITLE: Record<string, string> = {
    H: "水深 m", Vel: "流速 m/s", U: "X方向流速 m/s", V: "Y方向流速 m/s", Z: "水位 m",
};
const legendTitle = computed(() => mode.value === "particle" ? "流速 m/s" : (VAR_TITLE[mode.value] ?? mode.value));
function fmtNum(v: number) {
    return Math.abs(v) >= 100 ? v.toFixed(1) : v.toFixed(2);
}
const legendMax = computed(() => fmtNum(curRange.value.max));
const legendMin = computed(() => fmtNum(curRange.value.min));

// ---- 时间驱动 ----
function updateTime(tSec: number) {
    const m = meshMetaRef.value;
    if (!m) return;
    const tc = Math.min(Math.max(tSec, m.times[0]), m.times[m.times.length - 1]);
    curTime = tc;
    meshLayer?.setTime(tc);
    particleFlow?.setTime(tc);
    stats.frame = Math.round(tc / stepMs);
    stats.wet = frameStore ? frameStore.getViews(Math.min(Math.max(stats.frame, 0), m.frames.length - 1)).indices.length : 0;
}

function timeChange(ms: number) {
    updateTime(ms / 1000);
}

// ---- 粒子流 ----
function ensureParticle() {
    if (particleFlow || !meshData || !frameStore || !meshLayer) return;
    try {
        const meta = meshData.meta;
        const seedUV = computeSeedUV(meshData.seeds, meshData.mesh.lonLat, meta);
        const flow = new MeshParticleFlow({
            viewer,
            meta,
            frames: frameStore,
            lookup: meshData.lookup,
            seedUV,
            seedIds: meshData.seeds,
            triVerts: meshData.triVerts,
            count: particleCount,
            ...particleParam,
            speedMax: meta.ranges.Vel?.p95 ?? 1.5,
            minSpeed: meta.ranges.speed?.min ?? 0.001,
            onViewChange: (view, texture) => {
                meshLayer?.setParticleView(view);
                meshLayer?.setParticleTexture(texture);
            },
        });
        flow.setShowArrows(showArrows);
        flow.setTime(curTime);
        flow.start();
        particleFlow = flow;
        debug.__meshParticle = flow;
        meshLayer.setParticleView(flow.viewRect);
        meshLayer.setParticleTexture(flow.texture);
        warn.value = "";
    } catch (e) {
        console.error("[WaterMesh] 粒子流初始化失败", e);
        warn.value = `粒子流初始化失败: ${(e as Error).message ?? e}`;
    }
}

function destroyParticle() {
    if (!particleFlow) return;
    if (debug.__meshParticle === particleFlow) delete debug.__meshParticle;
    particleFlow.destroy();
    particleFlow = null;
    meshLayer?.setParticleTexture(undefined);
}

function rebuildParticle() {
    if (mode.value !== "particle") return;
    destroyParticle();
    ensureParticle();
}

function onParticleParam() {
    const flow = particleFlow;
    if (flow) {
        flow.applyParams({
            advect: particleParam.advect,
            fade: particleParam.fade,
            life: particleParam.life,
            dropRate: particleParam.dropRate,
            brightness: particleParam.brightness,
            pointSize: particleParam.pointSize,
            blendMode: particleParam.blendMode,
        });
    }
}

function onBlendMode() {
    const def = {add: 0.05, alpha: 0.15, normal: 1.0}[particleParam.blendMode];
    particleParam.brightness = def;
    onParticleParam();
}

// ---- 变量切换 ----
function onVariableChange(v: MeshDisplayMode) {
    mode.value = v;
    if (!meshLayer) return;
    if (v === "particle") {
        ensureParticle();
        if (particleFlow) {
            particleFlow.paused = false;
            particleFlow.setTime(curTime);
        }
        meshLayer.setParticleMode(true);
        particleFolder?.show();
    } else {
        meshLayer.setVariable(v);
        meshLayer.setParticleMode(false);
        if (particleFlow) particleFlow.paused = true;
        particleFolder?.hide();
    }
}

function onOpacityChange() {
    meshLayer?.setOpacity(opacity.value);
}

function onGridChange() {
    meshLayer?.setShowGrid(showGrid.value);
}

function onRefresh() {
    // 回到默认起播时刻(洪峰帧)
    prolusionStore.stopYbPlay();
    const ms = Math.round(defaultPlaySec.value * 1000);
    prolusionStore.setYbTime({curTime: ms});
    updateTime(defaultPlaySec.value);
}

// ---- GUI ----
const stats = reactive({frame: 0, wet: 0, frames: 0, hint: ""});
const guiParams = {
    variable: "H" as MeshDisplayMode,
    opacity: 0.85,
    showGrid: true,
};

function initGui() {
    gui = new GUI({title: "WaterMesh 水动力网格(三角网)", width: 300});
    gui.add(guiParams, "variable", {
        "水深 H": "H",
        "流速 Vel": "Vel",
        "X 分量 U": "U",
        "Y 分量 V": "V",
        "水位 Z": "Z",
        "粒子流": "particle",
    }).name("类型").onChange((v: MeshDisplayMode) => onVariableChange(v));

    gui.add(guiParams, "opacity", 0, 1, 0.01).name("透明度").onChange((v: number) => {
        opacity.value = v;
        onOpacityChange();
    });
    gui.add(guiParams, "showGrid").name("网格线").onChange((v: boolean) => {
        showGrid.value = v;
        onGridChange();
    });

    const actions = {定位: locate};
    gui.add(actions, "定位").name("🎯 定位");

    particleFolder = gui.addFolder("粒子流 (GPU)");
    let brightnessCtrl: any = null;
    particleFolder.add(particleParam, "blendMode", {
        "覆盖式(推荐)": "normal",
        "纯加法": "add",
        "src_alpha 加权加法": "alpha",
    }).name("混合模式").onChange(() => {
        onBlendMode();
        brightnessCtrl.updateDisplay();
    });
    particleFolder.add({count: particleCount}, "count", {
        "65k": 65536, "262k": 262144, "1M": 1048576,
    }).name("粒子数").onChange((v: number) => {
        particleCount = v;
        rebuildParticle();
    });
    particleFolder.add(particleParam, "advect", 0.5, 20, 0.5).name("推进").onChange(onParticleParam);
    particleFolder.add(particleParam, "fade", 0.9, 0.999, 0.001).name("拖尾保留").onChange(onParticleParam);
    brightnessCtrl = particleFolder.add(particleParam, "brightness", 0.005, 1, 0.005).name("亮度").onChange(onParticleParam);
    particleFolder.add(particleParam, "pointSize", 0.5, 4, 0.5).name("粒子大小(px)").onChange(onParticleParam);
    particleFolder.add(particleParam, "life", 1, 20, 1).name("寿命(s)").onChange(onParticleParam);
    particleFolder.add(particleParam, "dropRate", 0, 0.2, 0.005).name("回收流速(m/s)").onChange(onParticleParam);
    particleFolder.add({arrows: showArrows}, "arrows").name("流向箭头").onChange((v: boolean) => {
        showArrows = v;
        particleFlow?.setShowArrows(v);
    });
    particleFolder.add({重置: () => particleFlow?.reseed()}, "重置").name("↻ 重置粒子");
    particleFolder.hide();

    const infoFolder = gui.addFolder("信息");
    infoFolder.add(stats, "frame").name("帧号").listen().disable();
    infoFolder.add(stats, "wet").name("湿顶点").listen().disable();
    infoFolder.add(stats, "frames").name("总帧数").listen().disable();
    infoFolder.add(stats, "hint").name("说明").listen().disable();
    infoFolder.close();
}

let disposed = false;
const locate = () => meshLayer?.flyTo();
const debug = window as Window & {
    __meshLayer?: MeshLayer;
    __meshViewer?: Cesium.Viewer;
    __meshCesium?: typeof Cesium;
    __meshParticle?: MeshParticleFlow;
    __meshSetTime?: (sec: number) => void;
};
function debugSetTime(sec: number) {
    updateTime(sec);
    prolusionStore.setYbTime({curTime: Math.round(sec * 1000)});
}

let prevRootFontSize = "";
let prevDepthTestAgainstTerrain: boolean | null = null;

onMounted(async () => {
    // ybPanl 按 rem 基准设计(1rem=10px)
    prevRootFontSize = document.documentElement.style.fontSize;
    document.documentElement.style.fontSize = "10px";
    prolusionStore.setYbTime(PLAY_BACK_MESH);
    initGui();

    try {
        // 地形(郴州): 失败不阻塞
        try {
            const terrain = await Cesium.CesiumTerrainProvider.fromUrl(
                import.meta.env.VITE_APP_GISDATA + "/cz/dem/chenzhouDem"
            );
            if (disposed) return;
            viewer.terrainProvider = terrain;
        } catch (e) {
            console.warn("[WaterMesh] 地形加载失败(继续使用默认椭球)", e);
            warn.value = "地形加载失败（不影响水动力网格显示）";
        }
        if (disposed) return;
        // 让地形写入深度缓冲, 避免水面边界裙边透出地形
        prevDepthTestAgainstTerrain = viewer.scene.globe.depthTestAgainstTerrain;
        viewer.scene.globe.depthTestAgainstTerrain = true;

        const data = await loadMeshData();
        if (disposed) return;
        meshData = data;
        meshMetaRef.value = meshData.meta;
        frameStore = new FrameStore(meshData.meta, meshData.framesBuf);

        meshLayer = MeshLayer.create({
            viewer,
            meta: meshData.meta,
            mesh: meshData.mesh,
            frames: frameStore,
        });
        meshLayer.setOpacity(opacity.value);
        meshLayer.setShowGrid(showGrid.value);
        viewer.scene.primitives.add(meshLayer);
        mapStore.setCurLocate(locate);
        locate();
        debug.__meshLayer = meshLayer;
        debug.__meshViewer = viewer;
        debug.__meshCesium = Cesium;
        debug.__meshSetTime = debugSetTime;

        stats.frames = meshData.meta.frames.length;
        stats.hint = `${meshData.meta.vertexCount} 顶点 / ${meshData.meta.triangleCount} 三角形`;

        ready.value = true;
        // 默认: 从洪峰帧(湿区最大帧)开始; 时间轴范围仍从首个有效帧起(可回拖看涨水过程)
        const playSec = defaultPlaySec.value;
        updateTime(playSec);
        await nextTick();
        if (disposed) return;
        prolusionStore.setYbTime({curTime: Math.round(playSec * 1000)});
    } catch (e) {
        console.error("[WaterMesh] 初始化失败", e);
        loadError.value = (e as Error)?.message ?? String(e);
    }
});

onBeforeUnmount(() => {
    disposed = true;
    if (mapStore.curLocate === locate) mapStore.setCurLocate(null);
    if (debug.__meshSetTime === debugSetTime) {
        delete debug.__meshSetTime;
        if (debug.__meshLayer === meshLayer) delete debug.__meshLayer;
        if (debug.__meshViewer === viewer) delete debug.__meshViewer;
        if (debug.__meshCesium === Cesium) delete debug.__meshCesium;
    }
    gui?.destroy();
    gui = null;
    destroyParticle();
    if (meshLayer) {
        try {
            viewer?.scene?.primitives.remove(meshLayer);
        } catch (e) { /* ignore */ }
        try {
            meshLayer.destroy();
        } catch (e) { /* ignore */ }
        meshLayer = null;
    }
    if (viewer && prevDepthTestAgainstTerrain !== null) {
        viewer.scene.globe.depthTestAgainstTerrain = prevDepthTestAgainstTerrain;
    }
    prolusionStore.stopYbPlay();
    prolusionStore.setYbTime({advanceMs: 60 * 1e3, baseIntervalMs: 1000 / 60});
    document.documentElement.style.fontSize = prevRootFontSize;
});
</script>

<style lang="scss" scoped>
.mesh-water-container {
  position: relative;
  width: 100%;
  height: 100%;
}

.legend {
  position: absolute;
  right: 20px;
  bottom: 150px;
  z-index: 10;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  background: rgba(8, 18, 32, 0.78);
  border: 1px solid rgba(80, 160, 255, 0.35);
  border-radius: 8px;
  backdrop-filter: blur(4px);
  pointer-events: none;

  .legend-title {
    color: #cfe4ff;
    font-size: 14px;
  }

  .legend-main {
    display: flex;
    align-items: stretch;
    gap: 8px;

    .bar {
      width: 16px;
      height: 160px;
      border-radius: 3px;
      background: linear-gradient(
          to top,
          #002166 0%,
          #008cd9 25%,
          #33bf4c 50%,
          #f2d933 75%,
          #d91a1a 100%
      );

      &.diverging {
        background: linear-gradient(
            to top,
            #2970d9 0%,
            #a9c4ef 25%,
            #f5f5f5 50%,
            #f0b0a6 75%,
            #db331f 100%
        );
      }
    }

    .legend-labels {
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      font-size: 13px;
      color: #9db8d6;
    }
  }
}

.loading {
  position: absolute;
  inset: 0;
  z-index: 10;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #e6f0ff;
  background: rgba(8, 18, 32, 0.6);
  font-size: 14px;
  pointer-events: none;
}

.warn-tip {
  position: absolute;
  left: 50%;
  bottom: 140px;
  transform: translateX(-50%);
  z-index: 11;
  padding: 4px 12px;
  border-radius: 6px;
  background: rgba(120, 60, 0, 0.8);
  color: #ffd9a0;
  font-size: 12px;
  pointer-events: none;
}
</style>
