import {tiffToArrayBuffer, tiffToArrayBufferUV} from "./lib/decode";
import {TimeSeriesRasterSource} from "./lib/types";
import {AnyColorMapping} from "./lib/render-opts";
import gradientImg from "@/assets/images/tsRaster/color-step.png";

/**
 * 与 ArcGIS 版的差异:
 * 1. 坐标系由 wkid/WKT 改为 proj4 定义(EPSG:xxxx 或 +proj=...);
 * 2. 湖泊COD 的坐标系原版写的是 wkid 2436(带带号的 37 带, 假东偏 37,500,000), 而数据 x≈394725 只能是
 *    EPSG:2437(北京54 / 3度带 CM 117E, 假东偏 500,000): 用 2436 反算得到 Infinity, 用 2437 反算与原版给的中心点吻合。
 */
export type TsRasterDataMeta = {
    source: TimeSeriesRasterSource;
    mappings: AnyColorMapping[];
    timeRange: {min: number; max: number};
    timeStep: number; //相邻两帧的间隔(数据单位), 用作滑块步长
    timeUnit: string; //时间单位标签
    extent?: {west: number; south: number; east: number; north: number}; //定位范围(经纬度)
    center?: [number, number]; //定位中心(经纬度)
    scale?: number; //ArcGIS 比例尺, 1像素 = scale * 0.0002646 米
};

export function getDataClud(): TsRasterDataMeta {
    //Krasovsky 1940 Albers(原版为 WKT): 中央经线105, 标准纬线25/47
    const crs = "+proj=aea +lat_1=25 +lat_2=47 +lat_0=0 +lon_0=105 +x_0=0 +y_0=0 +ellps=krass +units=m +no_defs";
    const ncols = 3502,
        nrows = 1832,
        xllcorner = -1634866.75,
        yllcorner = 2189282.625,
        cellsize = 1000,
        NODATA_value = 128;
    return {
        timeRange: {min: 1990, max: 2020},
        timeStep: 5,
        timeUnit: "年",
        extent: {
            west: 86.3815596067,
            east: 126.189389268,
            south: 19.6121534695,
            north: 37.5341106793,
        },
        source: {
            type: "simple",
            times: [1990, 1995, 2000, 2005, 2010, 2015, 2020],
            extent: {
                xmin: xllcorner,
                xmax: xllcorner + cellsize * ncols,
                ymin: yllcorner,
                ymax: yllcorner + cellsize * nrows,
            },
            col: ncols,
            row: nrows,
            noDataValue: NODATA_value,
            crs,
            dataGetter: async (time: number) => {
                const fileBuffer = await fetch(import.meta.env.VITE_APP_MODELDATA + `/timing-raster/clud/YR_lucc_${time}.tif`).then(
                    (res) => {
                        if (!res.ok) throw new Error(`请求失败 ${res.status} ${res.url}`);
                        return res.arrayBuffer();
                    }
                );
                return tiffToArrayBuffer(fileBuffer) as Promise<Uint16Array>;
            },
        },
        mappings: [
            {
                type: "unique-value",
                mapping: [
                    {value: 11, color: "rgb(192, 162, 200)", label: "水田"},
                    {value: 12, color: "rgb(144, 121, 173)", label: "旱地"},
                    {value: 21, color: "rgb(49, 103, 69)", label: "有林地"},
                    {value: 22, color: "rgb(0, 123, 68)", label: "灌木林"},
                    {value: 23, color: "rgb(62, 179, 111)", label: "疏林地"},
                    {value: 24, color: "rgb(104, 190, 141)", label: "其他林地"},
                    {value: 31, color: "rgb(105, 130, 28)", label: "高覆盖度"},
                    {value: 32, color: "rgb(131, 174, 69)", label: "中覆盖度"},
                    {value: 33, color: "rgb(184, 210, 0)", label: "低覆盖度"},
                    {value: 41, color: "rgb(26, 68, 142)", label: "河渠"},
                    {value: 42, color: "rgb(62, 98, 174)", label: "湖泊"},
                    {value: 43, color: "rgb(90, 121, 186)", label: "水库坑塘"},
                    {value: 44, color: "rgb(0, 124, 188)", label: "永久性冰川雪地"},
                    {value: 45, color: "rgb(89, 185, 199)", label: "滩涂"},
                    {value: 46, color: "rgb(42, 131, 165)", label: "滩地"},
                    {value: 51, color: "rgb(79, 69, 93)", label: "城镇用地"},
                    {value: 52, color: "rgb(95, 65, 75)", label: "农村居民点"},
                    {value: 53, color: "rgb(114, 86, 100)", label: "其他建设用地"},
                    {value: 54, color: "rgb(113, 104, 109)", label: "光伏发电用地"},
                    {value: 61, color: "rgb(183, 155, 90)", label: "沙地"},
                    {value: 62, color: "rgb(200, 163, 56)", label: "戈壁"},
                    {value: 63, color: "rgb(122, 108, 63)", label: "盐碱地"},
                    {value: 64, color: "rgb(149, 110, 41)", label: "沼泽地"},
                    {value: 65, color: "rgb(173, 125, 76)", label: "裸土地"},
                    {value: 66, color: "rgb(136, 120, 87)", label: "裸岩石砾地"},
                    {value: 67, color: "rgb(141, 99, 74)", label: "其他"},
                    {value: 99, color: "blue", label: "海洋"},
                ],
            },
            {type: "gradient", stops: gradientImg, valueRange: [11, 99]} as AnyColorMapping,
        ],
    };
}

export function getDataDam(): TsRasterDataMeta {
    const start = 699600;
    const end = 912000;
    let now = start,
        step = 600;
    const times = [] as number[];
    while (now <= end) {
        times.push(now);
        now += step;
    }
    const ncols = 1298,
        nrows = 927,
        Xllcorner = 502809.125,
        Yllcorner = 3109014.5,
        cellsize = 30.0,
        Nodata_value = -9999;
    return {
        timeStep: step,
        timeUnit: "s",
        timeRange: {min: times[0], max: times[times.length - 1]},
        center: [120.22123523091079, 28.215367275108136],
        scale: 36111 * 4,
        source: {
            type: "simple",
            times,
            extent: {
                xmin: Xllcorner,
                xmax: Xllcorner + cellsize * ncols,
                ymin: Yllcorner,
                ymax: Yllcorner + cellsize * nrows,
            },
            col: ncols,
            row: nrows,
            noDataValue: Nodata_value,
            crs: "EPSG:4549", //CGCS2000 / 3度带 CM 120E
            dataGetter: async (time: number) => {
                const res = await fetch(import.meta.env.VITE_APP_MODELDATA + `/timing-raster/溃坝/hs_${time}.00sec.bin`);
                if (!res.ok) throw new Error(`请求失败 ${res.status} ${res.url}`);
                const result = await res.arrayBuffer();
                return new Float32Array(result);
            },
        },
        mappings: [
            {
                type: "class-break",
                truncHead: true,
                breaks: [
                    {min: 0.1, max: 2, color: "#1a9850"},
                    {min: 2, max: 10, color: "#66bd63"},
                    {min: 10, max: 20, color: "#a6d96a"},
                    {min: 20, max: 30, color: "#d9ef8b"},
                    {min: 30, max: 40, color: "#ffffbf"},
                    {min: 40, max: 50, color: "#fee08b"},
                    {min: 50, max: 60, color: "#fdae61"},
                    {min: 60, max: 70, color: "#f46d43"},
                    {min: 70, max: 80, color: "#d73027"},
                    {min: 80, max: Infinity, color: "#a50026"},
                ],
            },
        ],
    };
}

export function getDataDamVectorField(): TsRasterDataMeta {
    const start = 705000;
    const end = 747000;
    let now = start,
        step = 600;
    const times = [] as number[];
    while (now <= end) {
        times.push(now);
        now += step;
    }
    const ncols = 1298,
        nrows = 927,
        Xllcorner = 502809.125,
        Yllcorner = 3109014.5,
        cellsize = 30.0;
    return {
        timeStep: step,
        timeUnit: "s",
        timeRange: {min: start, max: end},
        center: [120.22123523091079, 28.215367275108136],
        scale: 36111 * 4,
        source: {
            type: "vector-field",
            extent: {
                xmin: Xllcorner,
                xmax: Xllcorner + cellsize * ncols,
                ymin: Yllcorner,
                ymax: Yllcorner + cellsize * nrows,
            },
            noDataValue: -9999,
            col: 1298,
            row: 927,
            times,
            crs: "EPSG:4549",
            dataGetter: async (time: number) => {
                const res = await fetch(import.meta.env.VITE_APP_MODELDATA + `/timing-raster/vector-field/v_${time}.00sec.tif`);
                if (!res.ok) throw new Error(`请求失败 ${res.status} ${res.url}`);
                const fileBuffer = await res.arrayBuffer();
                return tiffToArrayBufferUV(fileBuffer) as Promise<Float32Array>;
            },
        },
        mappings: [
            {
                type: "gradient",
                stops: gradientImg,
                truncHead: true,
            },
            {
                type: "class-break",
                truncHead: true,
                breaks: [
                    {min: 0, max: 2, color: "#1a9850"},
                    {min: 2, max: 10, color: "#66bd63"},
                    {min: 10, max: 20, color: "#a6d96a"},
                    {min: 20, max: 30, color: "#d9ef8b"},
                    {min: 30, max: 40, color: "#ffffbf"},
                    {min: 40, max: 50, color: "#fee08b"},
                    {min: 50, max: 60, color: "#fdae61"},
                    {min: 60, max: 70, color: "#f46d43"},
                    {min: 70, max: 80, color: "#d73027"},
                    {min: 80, max: 9999, color: "#a50026"},
                ].map((i) => {
                    i.min = (i.min / 10) * 1.5;
                    i.max = (i.max / 10) * 1.5;
                    return i;
                }),
            },
        ],
    };
}

export function getDataLake(): TsRasterDataMeta {
    const cell = 10,
        col = 675,
        row = 731,
        xll = 394725.4064316,
        yll = 3280334.241977;
    return {
        timeStep: 12,
        timeUnit: "h",
        timeRange: {min: 1, max: 288},
        center: [115.940478, 29.676773],
        scale: 36111 * 2,
        source: {
            type: "simple",
            times: [
                1, 13, 25, 37, 49, 61, 73, 85, 97, 109, 121, 133, 145, 157, 181, 193, 205, 217, 229, 241, 253, 265, 277,
                288,
            ],
            extent: {
                xmin: xll,
                xmax: xll + cell * col,
                ymin: yll,
                ymax: yll + cell * row,
            },
            col,
            row,
            noDataValue: -9999,
            //原版为 wkid 2436, 见文件头说明
            crs: "EPSG:2437",
            dataGetter: async (time: number) => {
                const res = await fetch(import.meta.env.VITE_APP_MODELDATA + `/timing-raster/COD/COD_${("000" + time).slice(-3)}.bin`);
                if (!res.ok) throw new Error(`请求失败 ${res.status} ${res.url}`);
                const result = await res.arrayBuffer();
                return new Float32Array(result);
            },
        },
        mappings: [
            {
                type: "gradient",
                valueRange: [20, 40],
                stops: [
                    {value: 0, color: "yellow"},
                    {value: 1, color: "red"},
                ],
            },
            {
                type: "class-break",
                breaks: {min: 0, max: 40, colors: ["yellow", "green", "red"]},
            },
        ],
    };
}

export function getDataUIS(): TsRasterDataMeta {
    return {
        timeStep: 5,
        timeUnit: "年",
        timeRange: {min: 2000, max: 2020},
        center: [114.302663, 30.578447],
        scale: 577790.55,
        source: {
            type: "simple",
            times: [2000, 2005, 2010, 2015, 2020],
            extent: {
                xmin: 7838312.0445,
                xmax: 11791812.0445,
                ymin: 2591231.094,
                ymax: 4369731.094,
            },
            col: 15814,
            row: 7114,
            noDataValue: 127,
            crs: "EPSG:54009", //World Mollweide
            dataGetter: async (time: number) => {
                const res = await fetch(import.meta.env.VITE_APP_MODELDATA + `/timing-raster/uis/YR_UIS_${time}.tif`);
                if (!res.ok) throw new Error(`请求失败 ${res.status} ${res.url}`);
                const fileBuffer = await res.arrayBuffer();
                return tiffToArrayBuffer(fileBuffer) as Promise<Uint8Array>;
            },
        },
        mappings: [
            {
                type: "gradient",
                valueRange: [1, 120],
                stops: [
                    {value: 0, color: "yellow"},
                    {value: 1, color: "green"},
                ],
            },
        ],
    };
}
