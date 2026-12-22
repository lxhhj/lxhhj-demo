import * as C from "cesium";
import {VTileInfo} from "./interface";
import {LRUCache} from "./LRU";
import {WEB_MERCATOR_RADIUS} from "./crs";

const ELLIPSOID = C.Ellipsoid.WGS84;

//每条边细分的段数: 低层级瓦片跨度大, 需要细分才能贴合椭球面
function segmentCount(level: number) {
    return Math.min(64, Math.max(2, 256 >> level));
}

export interface TileGeometry {
    vertexArray: C.VertexArray;
    count: number;
    boundingVolume: C.BoundingSphere;
}

//瓦片在WGS84椭球面上的网格, 顶点在Web墨卡托空间均匀分布, 因此 st 直接就是瓦片纹理坐标(v=0在北)
export function buildTileGeometry(context: C.Context, tile: VTileInfo): TileGeometry {
    const n = segmentCount(tile.z);
    const side = n + 1;
    const vertexCount = side * side;
    const vertices = new Float32Array(vertexCount * 8);
    const positions = new Array<C.Cartesian3>(vertexCount);
    for (let i = 0; i <= n; i++) {
        //自北向南
        const y = tile.ymax - (tile.height * i) / n;
        const lat = 2 * Math.atan(Math.exp(y / WEB_MERCATOR_RADIUS)) - Math.PI / 2;
        for (let j = 0; j <= n; j++) {
            const x = tile.xmin + (tile.width * j) / n;
            const index = i * side + j;
            const position = C.Cartesian3.fromRadians(x / WEB_MERCATOR_RADIUS, lat, 0, ELLIPSOID, new C.Cartesian3());
            positions[index] = position;
            C.EncodedCartesian3.writeElements(position, vertices, index * 8);
            vertices[index * 8 + 6] = j / n;
            vertices[index * 8 + 7] = i / n;
        }
    }
    const indices = new Uint16Array(n * n * 6);
    let k = 0;
    for (let i = 0; i < n; i++) {
        for (let j = 0; j < n; j++) {
            const a = i * side + j, //西北
                b = a + 1, //东北
                c = a + side, //西南
                d = c + 1; //东南
            indices[k++] = a;
            indices[k++] = c;
            indices[k++] = b;
            indices[k++] = b;
            indices[k++] = c;
            indices[k++] = d;
        }
    }
    const vertexBuffer = C.Buffer.createVertexBuffer({
        context,
        typedArray: vertices,
        usage: C.BufferUsage.STATIC_DRAW,
    });
    const indexBuffer = C.Buffer.createIndexBuffer({
        context,
        typedArray: indices,
        usage: C.BufferUsage.STATIC_DRAW,
        indexDatatype: C.IndexDatatype.UNSIGNED_SHORT,
    });
    const attributes = [
        {index: 0, componentsPerAttribute: 3, offsetInBytes: 0}, // positionHigh
        {index: 1, componentsPerAttribute: 3, offsetInBytes: 12}, // positionLow
        {index: 2, componentsPerAttribute: 2, offsetInBytes: 24}, // st
    ].map((item) => ({
        index: item.index,
        vertexBuffer,
        componentsPerAttribute: item.componentsPerAttribute,
        componentDatatype: C.ComponentDatatype.FLOAT,
        offsetInBytes: item.offsetInBytes,
        strideInBytes: 32,
    }));
    return {
        vertexArray: new C.VertexArray({context, attributes, indexBuffer}),
        count: indices.length,
        boundingVolume: C.BoundingSphere.fromPoints(positions),
    };
}

//瓦片几何缓存, 按LRU淘汰
export class TileGeometryCache {
    private cache: LRUCache<TileGeometry, string>;

    constructor(private context: C.Context, capacity = 1200) {
        this.cache = new LRUCache<TileGeometry, string>(capacity, {
            onRemove: (geometry) => {
                geometry.vertexArray.destroy();
            },
        });
    }

    get(tile: VTileInfo): TileGeometry {
        const hit = this.cache.get(tile.id);
        if (hit) return hit;
        const geometry = buildTileGeometry(this.context, tile);
        this.cache.add(tile.id, geometry);
        return geometry;
    }

    clear() {
        this.cache.clear("clear");
    }
}
