import {VTileInfo} from "./interface";

//瓦片像素尺寸, 重投影输出纹理与此一致
export const TILE_SIZE = 256;

//Web 墨卡托半宽 (π · WGS84 长半轴)
export const WEB_MERCATOR_HALF = 20037508.342789244;

export interface Lod {
    level: number;
    resolution: number;
    scale: number;
}

export interface TileScheme {
    origin: {x: number; y: number};
    size: [number, number];
    lods: Lod[];
}

//与 ArcGIS TileInfo.create(3857, 256) 一致的 Web 墨卡托 LOD 表, 原点在左上
export function createWebMercatorTileScheme(maxLevel = 22): TileScheme {
    const lods = [] as Lod[];
    for (let level = 0; level <= maxLevel; level++) {
        lods.push({
            level,
            resolution: (WEB_MERCATOR_HALF * 2) / (TILE_SIZE * 2 ** level),
            scale: 591657527.591555 / 2 ** level,
        });
    }
    return {
        origin: {x: -WEB_MERCATOR_HALF, y: WEB_MERCATOR_HALF},
        size: [TILE_SIZE, TILE_SIZE],
        lods,
    };
}
