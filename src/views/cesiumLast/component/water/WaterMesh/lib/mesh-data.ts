// WaterMesh 数据加载: meta.json + mesh.bin + frames.bin + lookup.bin + seeds.bin
// 数据包由 tools/nc2mesh.py 从 NC 文件生成(110901.nc → data/110901/)
import rawMeta from "../data/110901/meta.json";
import meshUrl from "../data/110901/mesh.bin?url";
import framesUrl from "../data/110901/frames.bin?url";
import lookupUrl from "../data/110901/lookup.bin?url";
import seedsUrl from "../data/110901/seeds.bin?url";
import triVertsUrl from "../data/110901/triVerts.bin?url";

export interface MeshRange {
    min: number;
    max: number;
    p95?: number;
    p97?: number;
    p99?: number;
    p95abs?: number;
    maxabs?: number;
}

export interface MeshFrameMeta {
    /** 相对秒 */
    t: number;
    wetCount: number;
    /** frames.bin 字节偏移 */
    offset: number;
    length: number;
}

export interface MeshMeta {
    format: string;
    version: number;
    name: string;
    variables: string[];
    vertexCount: number;
    triangleCount: number;
    crs: string;
    bbox: { west: number; south: number; east: number; north: number };
    center: [number, number];
    grid: { origin: [number, number]; cellsize: number; width: number; height: number; rowOrder: string };
    vertexTex: { width: number; height: number };
    triTex?: { width: number; height: number };
    times: number[];
    startTime?: string;
    firstValidFrame: number;
    ranges: Record<string, MeshRange>;
    frames: MeshFrameMeta[];
    seedCount: number;
}

export const MESH_META = rawMeta as unknown as MeshMeta;

export interface MeshGeometry {
    /** WGS84 经纬度交错 [lon0, lat0, lon1, lat1, ...]，长度 = 2 * vertexCount */
    lonLat: Float64Array;
    /** 三角形顶点索引（0-based），长度 = 3 * triangleCount */
    triangles: Uint32Array;
}

export interface FrameViews {
    indices: Uint32Array;
    H: Float32Array;
    Z: Float32Array;
    U: Float32Array;
    V: Float32Array;
}

export interface LoadedMeshData {
    meta: MeshMeta;
    mesh: MeshGeometry;
    framesBuf: ArrayBuffer;
    lookup: Float32Array;
    seeds: Uint32Array;
    /** 三角形→顶点号 (RGBA32F: v0, v1, v2, 0), 纹理尺寸 meta.triTex */
    triVerts: Float32Array;
}

export interface TimePair {
    i: number;
    j: number;
    blend: number;
}

async function fetchBuf(url: string): Promise<ArrayBuffer> {
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`fetch ${url} -> ${resp.status}`);
    return resp.arrayBuffer();
}

/** mesh.bin: 'TWMESH01' + uint32 vertexCount + uint32 triangleCount + float64 lonlat[2N] + uint32 tris[3M] */
export function parseMeshBuffer(buf: ArrayBuffer, meta: MeshMeta): MeshGeometry {
    const u8 = new Uint8Array(buf, 0, 8);
    const magic = String.fromCharCode(u8[0], u8[1], u8[2], u8[3], u8[4], u8[5], u8[6], u8[7]);
    if (magic !== "TWMESH01") throw new Error(`mesh.bin magic mismatch: ${magic}`);
    const dv = new DataView(buf);
    const vertexCount = dv.getUint32(8, true);
    const triangleCount = dv.getUint32(12, true);
    if (vertexCount !== meta.vertexCount || triangleCount !== meta.triangleCount) {
        throw new Error(`mesh.bin size mismatch: ${vertexCount}/${triangleCount}`);
    }
    const lonLat = new Float64Array(buf, 16, vertexCount * 2);
    const triOffset = 16 + vertexCount * 16;
    const triangles = new Uint32Array(buf, triOffset, triangleCount * 3);
    return {lonLat, triangles};
}

/** seeds.bin: uint32 顶点号列表 → bbox 归一化 UV [u,v] 交错数组 */
export function computeSeedUV(seeds: Uint32Array, lonLat: Float64Array, meta: MeshMeta): Float32Array {
    const {west, south, east, north} = meta.bbox;
    const dw = east - west, dh = north - south;
    const out = new Float32Array(seeds.length * 2);
    for (let k = 0; k < seeds.length; k++) {
        const id = seeds[k];
        out[k * 2] = (lonLat[id * 2] - west) / dw;
        out[k * 2 + 1] = (lonLat[id * 2 + 1] - south) / dh;
    }
    return out;
}

/** 稀疏帧数据视图(直接指向 framesBuf, 零拷贝) */
export function getFrameViews(framesBuf: ArrayBuffer, meta: MeshMeta, frameIdx: number): FrameViews {
    const fm = meta.frames[frameIdx];
    if (!fm) throw new Error(`frame ${frameIdx} out of range`);
    const dv = new DataView(framesBuf);
    let off = fm.offset;
    const wet = dv.getUint32(off, true);
    if (wet !== fm.wetCount) throw new Error(`frame ${frameIdx} wetCount mismatch (${wet} != ${fm.wetCount})`);
    off += 4;
    const indices = new Uint32Array(framesBuf, off, wet);
    off += wet * 4;
    const H = new Float32Array(framesBuf, off, wet);
    off += wet * 4;
    const Z = new Float32Array(framesBuf, off, wet);
    off += wet * 4;
    const U = new Float32Array(framesBuf, off, wet);
    off += wet * 4;
    const V = new Float32Array(framesBuf, off, wet);
    return {indices, H, Z, U, V};
}

const DRY_SENTINEL = -9999;

/**
 * 帧数据访问器:
 *  - locateTime(t): 时刻(秒) → 帧对 (i, j) + blend(与 twoWater 一致: 相邻帧插值)
 *  - packed(idx):    稀疏帧 → 顶点纹理排布的 RGBA32F 数据 (R=H, G=Z, B=U, A=V, 干区=-9999)
 *  - getViews(idx):  稀疏帧原始视图
 */
export class FrameStore {
    readonly meta: MeshMeta;
    private buf: ArrayBuffer;
    private cache = new Map<number, Float32Array>();
    private cap = 8;
    readonly texW: number;
    readonly texH: number;

    constructor(meta: MeshMeta, framesBuf: ArrayBuffer) {
        this.meta = meta;
        this.buf = framesBuf;
        this.texW = meta.vertexTex.width;
        this.texH = meta.vertexTex.height;
    }

    getViews(idx: number): FrameViews {
        return getFrameViews(this.buf, this.meta, idx);
    }

    /** 时刻(相对秒) → 相邻帧对与插值系数 */
    locateTime(t: number): TimePair {
        const times = this.meta.times;
        const n = times.length;
        if (n === 0) return {i: 0, j: 0, blend: 0};
        const tc = Math.min(Math.max(t, times[0]), times[n - 1]);
        let i = 0;
        while (i < n - 1 && times[i + 1] <= tc) i++;
        const j = Math.min(i + 1, n - 1);
        const span = times[j] - times[i];
        const blend = i === j ? 0 : span > 0 ? (tc - times[i]) / span : 0;
        return {i, j, blend};
    }

    /** 稀疏帧 → 顶点纹理数据: Float32Array(texW*texH*4), 未填充顶点 = -9999 */
    packed(idx: number): Float32Array {
        const hit = this.cache.get(idx);
        if (hit) {
            this.cache.delete(idx);
            this.cache.set(idx, hit);
            return hit;
        }
        const total = this.texW * this.texH * 4;
        const out = new Float32Array(total);
        out.fill(DRY_SENTINEL);
        const v = this.getViews(idx);
        const n = v.indices.length;
        const {indices, H, Z, U, V} = v;
        for (let k = 0; k < n; k++) {
            const o = indices[k] * 4;
            out[o] = H[k];
            out[o + 1] = Z[k];
            out[o + 2] = U[k];
            out[o + 3] = V[k];
        }
        this.cache.set(idx, out);
        while (this.cache.size > this.cap) {
            const oldest = this.cache.keys().next().value as number;
            this.cache.delete(oldest);
        }
        return out;
    }
}

let loadingPromise: Promise<LoadedMeshData> | null = null;

/** 加载整个数据包(单例缓存, 模块内只加载一次) */
export function loadMeshData(): Promise<LoadedMeshData> {
    if (loadingPromise) return loadingPromise;
    loadingPromise = (async () => {
        const meta = MESH_META;
        const [meshBuf, framesBuf, lookupBuf, seedsBuf, triVertsBuf] = await Promise.all([
            fetchBuf(meshUrl),
            fetchBuf(framesUrl),
            fetchBuf(lookupUrl),
            fetchBuf(seedsUrl),
            fetchBuf(triVertsUrl),
        ]);
        const mesh = parseMeshBuffer(meshBuf, meta);
        const lookup = new Float32Array(lookupBuf);
        const seeds = new Uint32Array(seedsBuf);
        const triVerts = new Float32Array(triVertsBuf);
        return {meta, mesh, framesBuf, lookup, seeds, triVerts};
    })();
    loadingPromise.catch(() => {
        loadingPromise = null;
    });
    return loadingPromise;
}

/** 变量显示范围: 顺序色带(H/Vel/Z) 或 发散色带(U/V, ±p95abs) */
export function variableDisplayRange(meta: MeshMeta, variable: string): {min: number; max: number; diverging: boolean} {
    const r = meta.ranges[variable] ?? {min: 0, max: 1};
    if (variable === "U" || variable === "V") {
        const a = r.p95abs ?? r.maxabs ?? Math.max(Math.abs(r.min), Math.abs(r.max));
        return {min: -a, max: a, diverging: true};
    }
    return {min: r.min, max: r.p95 ?? r.max, diverging: false};
}
