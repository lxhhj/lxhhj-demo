import proj4 from "proj4";

/**
 * 坐标系: "EPSG:xxxx" 或 proj4 定义字符串。
 * 原版使用 ArcGIS 的 wkid/WKT, 这里统一改为 proj4 定义。
 */
export type CRSProperties = string;

//proj4 内置只有 4326/3857, 其余用到的坐标系在这里登记
const defs: Record<string, string> = {
    //CGCS2000 / 3-degree Gauss-Kruger CM 120E
    "EPSG:4549": "+proj=tmerc +lat_0=0 +lon_0=120 +k=1 +x_0=500000 +y_0=0 +ellps=GRS80 +units=m +no_defs",
    //Beijing 1954 / 3-degree Gauss-Kruger CM 117E
    "EPSG:2437": "+proj=tmerc +lat_0=0 +lon_0=117 +k=1 +x_0=500000 +y_0=0 +ellps=krass +units=m +no_defs",
    //World Mollweide
    "EPSG:54009": "+proj=moll +lon_0=0 +x_0=0 +y_0=0 +ellps=WGS84 +datum=WGS84 +units=m +no_defs",
};
for (const name in defs) {
    if (!proj4.defs(name)) proj4.defs(name, defs[name]);
}

export interface Extent {
    xmin: number;
    ymin: number;
    xmax: number;
    ymax: number;
}

export interface Projector {
    /** 源坐标系与目标坐标系是否相同 */
    isSame: boolean;
    /** 源坐标 => 目标坐标 */
    project: (pointSrc: number[]) => number[];
    /** 目标坐标 => 源坐标 */
    invert: (pointDst: number[]) => number[];
}

//proj4 的定义串顺序不影响含义, 统一排序后再比较
function normalize(def: string) {
    return def
        .split(/\s+/)
        .filter(Boolean)
        .sort()
        .join(" ");
}

//取坐标系的 proj4 定义串; 未登记的定义串原样返回
function definition(crs: CRSProperties): string {
    const def = proj4.defs(crs);
    return typeof def === "string" ? def : crs;
}

export function createProjector(srcCrs: CRSProperties, dstCrs: CRSProperties): Projector {
    const srcDef = definition(srcCrs);
    const dstDef = definition(dstCrs);
    const identity = (p: number[]) => [p[0], p[1]];
    if (normalize(srcDef) === normalize(dstDef)) {
        return {isSame: true, project: identity, invert: identity};
    }
    const forward = proj4(srcDef, dstDef);
    return {
        isSame: false,
        project: (p) => forward.forward(p),
        invert: (p) => forward.inverse(p),
    };
}

//Web墨卡托使用的球体半径, 与 Cesium.WebMercatorProjection / 瓦片方案 origin 一致
export const WEB_MERCATOR_RADIUS = 6378137;

//经纬度(弧度) => Web墨卡托(米)
export function lonLatToMercator(lon: number, lat: number): [number, number] {
    return [lon * WEB_MERCATOR_RADIUS, Math.log(Math.tan(Math.PI / 4 + lat / 2)) * WEB_MERCATOR_RADIUS];
}

//Web墨卡托(米) => 经纬度(弧度)
export function mercatorToLonLat(x: number, y: number): [number, number] {
    return [x / WEB_MERCATOR_RADIUS, 2 * Math.atan(Math.exp(y / WEB_MERCATOR_RADIUS)) - Math.PI / 2];
}
