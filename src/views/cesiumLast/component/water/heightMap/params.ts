/**
 * @description 高度图水体的面板参数与控件声明（长度单位均为米，面板中标 km 的除外）
 */
import * as Cesium from "cesium";

// 面板参数默认值
export const createParams = () => ({
    // 范围
    extentKm: 10,           // 范围边长 km
    showBox: true,          // 显示范围框
    // 水体
    waterDepth: 0,          // 水深 m：最低处的深度，水面 = 盒底 + 水深；捕抓后按地形起伏给出默认值
    waterColor: "#1a6f8f",  // 水体颜色
    turbidity: 1,           // 浑浊度: 越大水越不透
    foam: 0.6,              // 岸线泡沫
    foamWidth: 1.5,         // 泡沫宽度 m
    refraction: 0.01,       // 折射扭曲
    // 波纹与高光
    waveStrength: 0.8,      // 波纹强度
    waveScale: 30,          // 波纹尺度 m
    waveSpeed: 1,           // 流动速度
    waveDir: 45,            // 风向 °
    specIntensity: 0.8,     // 高光强度
    specShininess: 400,     // 高光锐度
    // 天空反射
    skyColor: "#7fb8e6",    // 天空颜色
    horizonColor: "#dce9f2",// 地平线颜色
    sunColor: "#fff3d6",    // 太阳颜色
    reflectivity: 1,        // 反射强度
    sunHour: 14,            // 光照时间 h
    // 模拟
    rain: 0,                // 降雨强度: 每步水深增量
    evaporation: 0,         // 蒸发强度: 每步水深减量，默认 0 保证设置的水深不会随时间消失
    flowStrength: 0.25,     // 流动强度
    flowDamping: 0.995,     // 流动惯性
    simSpeed: 1,            // 模拟速度 步/帧
    paused: false,          // 暂停
    // 水源点
    setSource: false,       // 点击设置水源
    sourceRate: 0.02,       // 流量: 每步水深增量
    sourceRadius: 100,      // 半径 m
});

export type HeightMapParams = ReturnType<typeof createParams>;

export interface ParamControl {
    /** 参数键名 */
    key: string;
    /** 面板显示名 */
    label: string;
    min?: number;
    max?: number;
    step?: number;
    /** 小数位数 */
    decimals?: number;
    /** 是否为颜色选择器 */
    color?: boolean;
    /** 为按钮时对应 index.vue 中 actions 的方法名 */
    action?: string;
    /** 松手后才触发 onParamChange（重新捕抓这类代价高的操作用） */
    finish?: boolean;
}

export interface ParamGroup {
    title: string;
    /** 是否默认展开 */
    open?: boolean;
    controls: ParamControl[];
}

/** 进入页面时默认生成水体的位置（皖南山区，地形起伏明显，能直接看到水体） */
export const DEFAULT_CENTER = [118.25, 30.15];

/** 捕抓后默认水深占地形起伏（最高减最低）的比例 */
export const DEFAULT_DEPTH_RATIO = 0.1;

// 顶层控件：最常用的直接放在面板最外面，"点击地图选点"按钮在 index.vue 中创建
export const TOP_CONTROLS: ParamControl[] = [
    {key: "waterDepth", label: "最低处水深 m", min: 0, max: 2000, step: 1},
    {key: "waterColor", label: "水体颜色", color: true},
    {key: "turbidity", label: "浑浊度", min: 0.05, max: 3, step: 0.05, decimals: 2},
    {key: "foam", label: "岸线泡沫", min: 0, max: 1, step: 0.05, decimals: 2},
    {key: "extentKm", label: "范围边长 km", min: 1, max: 20, step: 0.5, decimals: 1, finish: true},
    {key: "showBox", label: "显示范围框"},
];

export const PARAM_GROUPS: ParamGroup[] = [
    {
        title: "外观细节", controls: [
            {key: "refraction", label: "折射扭曲", min: 0, max: 0.05, step: 0.001, decimals: 3},
            {key: "foamWidth", label: "泡沫宽度 m", min: 0, max: 10, step: 0.1, decimals: 1},
        ]
    },
    {
        title: "波纹与高光", controls: [
            {key: "waveStrength", label: "波纹强度", min: 0, max: 5, step: 0.1, decimals: 1},
            {key: "waveScale", label: "波纹尺度 m", min: 1, max: 200, step: 1},
            {key: "waveSpeed", label: "流动速度", min: 0, max: 3, step: 0.1, decimals: 1},
            {key: "waveDir", label: "风向 °", min: 0, max: 360, step: 5},
            {key: "specIntensity", label: "高光强度", min: 0, max: 10, step: 0.1, decimals: 1},
            {key: "specShininess", label: "高光锐度", min: 8, max: 2048, step: 8},
        ]
    },
    {
        title: "天空反射", controls: [
            {key: "skyColor", label: "天空颜色", color: true},
            {key: "horizonColor", label: "地平线颜色", color: true},
            {key: "sunColor", label: "太阳颜色", color: true},
            {key: "reflectivity", label: "反射强度", min: 0, max: 1.5, step: 0.05, decimals: 2},
            {key: "sunHour", label: "光照时间 h", min: 0, max: 24, step: 0.1, decimals: 1},
        ]
    },
    {
        title: "模拟", controls: [
            {key: "rain", label: "降雨强度", min: 0, max: 0.05, step: 0.001, decimals: 3},
            {key: "evaporation", label: "蒸发强度", min: 0, max: 0.02, step: 0.0005, decimals: 4},
            {key: "flowStrength", label: "流动强度", min: 0.05, max: 1, step: 0.01, decimals: 2},
            {key: "flowDamping", label: "流动惯性", min: 0.9, max: 0.999, step: 0.001, decimals: 3},
            {key: "simSpeed", label: "模拟速度 步/帧", min: 0, max: 4, step: 1},
            {key: "paused", label: "暂停"},
            {action: "reset", label: "重置为当前水深"},
        ]
    },
    {
        title: "水源点", controls: [
            {key: "setSource", label: "点击设置水源"},
            {key: "sourceRate", label: "流量", min: 0, max: 0.2, step: 0.002, decimals: 3},
            {key: "sourceRadius", label: "半径 m", min: 20, max: 2000, step: 10},
            {action: "clearSource", label: "清除水源"},
        ]
    },
];

const srgbToLinear = (c: number) => c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);

/**
 * 面板的十六进制颜色转 Cesium.Color，场景为 HDR 时颜色缓冲为线性空间需做转换
 * @param {string} hex 十六进制颜色
 * @param {Cesium.Color} result 复用的 Color
 * @param {boolean} hdr 是否转为线性颜色
 * @returns {Cesium.Color}
 */
export const colorToLinear = (hex: string, result: Cesium.Color, hdr: boolean) => {
    const color = Cesium.Color.fromCssColorString(hex, result);
    if (hdr) {
        color.red = srgbToLinear(color.red);
        color.green = srgbToLinear(color.green);
        color.blue = srgbToLinear(color.blue);
    }
    return color;
};
