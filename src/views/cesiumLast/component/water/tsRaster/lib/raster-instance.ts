import * as C from "cesium";
import {clamp, isNil} from "lodash-es";
import {
    AbortError,
    asyncTaskScheduler,
    ClassBreakColorMappingData,
    ColorMappingTypeCode,
    EnumTaskStatus,
    getFramePrediction,
    GradientColorMappingData,
    idleSyncTaskScheduler,
    isAbortError,
} from "./common";
import {
    createTileBoundMap,
    createTileWeightMap,
    diffAscArrays,
    findIntervalIndexThatValueIn,
    findMinLevel,
    rafThrottle,
    resolveEmptyTileIdInBounds,
} from "./misc";
import type {CheckedRasterSource} from "./misc";
import {downSamplingImageBitmap} from "./down-sampling";
import {LRUCache} from "./LRU";
import {RasterTileSplitResult} from "./raster-messages";
import {initRasterWorker} from "./raster-worker-initial";
import {createCpuColorLookup, Rgba} from "./color-mapping-data";
import {parseColor} from "./color-mapping";
import {createVTileTreeWithScheme, getChildrenTiles, getTileId, VTileNode} from "./tile";
import {TILE_SIZE, TileScheme} from "./tile-scheme";
import {RenderTile, RasterRenderResources, RasterTileProjectedData, RasterTileRecord, RasterTileRenderResource} from "./types";
import {buildTileGeometry, TileGeometry} from "./tile-geometry";
import {computeCameraViewState, rectCenter} from "./view-state";
import {TILE_FRAGMENT_SHADER, TILE_VERTEX_SHADER} from "./shaders";
import {ARROW_INSTANCE_STRIDE, ArrowStyle, VectorFieldArrows} from "./arrows";
import {mercatorToLonLat} from "./crs";
import {extentIntersection} from "./geometry";
import type {TimeSeriesRasterLayer} from "./TimeSeriesRasterLayer";
import type {RasterSimpleRenderOpts, VectorFieldRenderOpts} from "./render-opts";
import {Extent} from "./crs";

//取消的原因均为 AbortError
const ReasonMap = {
    dataSourceChange: () => AbortError("数据源变更"),
    lowPriorityTask: () => AbortError("取消低优先级任务"), //时间空间不在范围内
    timeOutOfRange: () => AbortError("时间超出范围"),
    codeMapChange: () => AbortError("映射表变更"),
};

const EPSILON = 0.01;
//缓存瓦片绘制资源的上限(含几何)
const HOLDER_CAPACITY = 1500;
//箭头采样点数量上限, 超出时间隔翻倍
const MAX_ARROW_SAMPLES = 8192;
const EMPTY_INSTANCES = new Float32Array(0);
const ellipsoid = C.Ellipsoid.WGS84;

type TimeState = {
    curTime: number;
    beforeIndex: number;
    afterIndex: number;
    eagerTimes: number[]; //当前需要渲染的时间
    restTimes: number[]; //后续待渲染的时间
};
type TileState = {
    version: number;
    curRenderLevel: number; //当前渲染瓦片的等级
    curRenderLevelTileIds: string[]; //当前等级的bound内瓦片
    curBaseLevelTileIds: string[]; //baseLevel的bound内瓦片
    renderExtent: Extent; //当前可视范围
};
type DownSamplingTaskDesc = {tileId: string; time: number; key: string};

type TileHolder = {
    geometry: TileGeometry;
    key1: string;
    key2: string;
    tex1: C.Texture | null;
    tex2: C.Texture | null;
    decode1: C.Cartesian4;
    decode2: C.Cartesian4;
    enable: C.Cartesian2;
    command: C.DrawCommand;
};

type ArrowVectors = {
    key: string;
    points: Float64Array; //Web墨卡托坐标 [x0,y0,x1,y1,...]
    v1: Float32Array;
    v2: Float32Array;
};

export interface RasterInstanceDeps {
    layer: TimeSeriesRasterLayer;
    viewer: C.Viewer;
    context: C.Context;
    source: CheckedRasterSource;
    splitResult: RasterTileSplitResult;
    ports: MessagePort[];
    tileScheme: TileScheme;
}

function getKey(tileId: string, time: number) {
    return [tileId, time].join(":");
}

function sameIds(a: string[], b: string[]) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

//Web墨卡托矩形对应的包围球(四个角点在椭球面上的位置)
function boundsOfExtent(rect: Extent, result?: C.BoundingSphere | null) {
    const points = [] as C.Cartesian3[];
    for (const [x, y] of [
        [rect.xmin, rect.ymin],
        [rect.xmax, rect.ymin],
        [rect.xmin, rect.ymax],
        [rect.xmax, rect.ymax],
    ]) {
        const [lon, lat] = mercatorToLonLat(x, y);
        points.push(C.Cartesian3.fromRadians(lon, lat, 0, ellipsoid));
    }
    return C.BoundingSphere.fromPoints(points, result ?? undefined);
}

//与原版 mappingSize 一致: 值域内线性映射, 不截断
function mappingSize(value: number, sizeRange: [number, number], valueRange: [number, number]) {
    if (value === 0) return 0;
    if (sizeRange[0] === sizeRange[1]) return sizeRange[0];
    const per =
        valueRange[0] === valueRange[1] ? 1 : (value - valueRange[0]) / (valueRange[1] - valueRange[0]);
    return sizeRange[0] + (sizeRange[1] - sizeRange[0]) * per;
}

/**
 * 单个数据源的渲染实例(对应原版 createRenderInstances 的闭包):
 * 瓦片资源调度、金字塔、可视瓦片计算与 Cesium 绘制命令都在这里。
 */
export class RasterRenderInstance {
    readonly tileScheme: TileScheme;
    readonly fullExtent: Extent;
    readonly baseLevel: number; //重投影的level
    readonly baseTileIdSet: Set<string>;
    readonly minLevel: number;
    private worker!: Awaited<ReturnType<typeof initRasterWorker>>;
    private destroyed = false;
    private loading = false;

    private baseLevelBounds: number[]; //baselevel tile边界[colmin, colmax, rowmin, rowmax]
    private buildPyramid: boolean; //是否构建金字塔
    private tileBoundsMap: ReturnType<typeof createTileBoundMap>; //每个等级的瓦片边界, 边界外的一定无数据
    private weightMap: Record<number, number>; //瓦片权重,用于统计加载进度
    private getTileNode: (id: string) => VTileNode;
    private isUniqueMapping = false;

    private timeState: TimeState | null = null;
    private tileState: TileState | null = null;
    private tilesVersion = 0;
    private view: ReturnType<typeof computeCameraViewState> | null = null;
    private viewChanged = false;
    private lastViewMatrix = new C.Matrix4();
    private lastProjectionMatrix = new C.Matrix4();
    private lastSize = "";

    //瓦片资源
    private emptyKeySet = new Set<string>(); //某个tile在某个时间无数据
    private boundsEmptyTileIdSet: Set<string>; //金字塔内空tile(仅bound范围内), 在任意时间均无数据
    private recordMap = new Map<string, RasterTileRecord>();
    private baseCache: LRUCache<RasterTileRenderResource, string>;
    private baseScheduler: ReturnType<typeof asyncTaskScheduler<RasterTileRecord, RasterTileProjectedData>>;
    private pyramidCache = {} as Record<number /* level */, LRUCache<RasterTileRenderResource, string>>;
    private pyramidIdle: ReturnType<typeof idleSyncTaskScheduler<DownSamplingTaskDesc, {done: number}>> | null = null;
    private delayTimer: ReturnType<typeof setTimeout> | undefined;

    //绘制
    private tileSampler = new C.Sampler({
        minificationFilter: C.TextureMinificationFilter.NEAREST,
        magnificationFilter: C.TextureMagnificationFilter.NEAREST,
        wrapS: C.TextureWrap.CLAMP_TO_EDGE,
        wrapT: C.TextureWrap.CLAMP_TO_EDGE,
    });
    private dummyTexture: C.Texture;
    private holders = new Map<string, TileHolder>();
    private programs = new Map<string, C.ShaderProgram>();
    private renderState = C.RenderState.fromCache({
        depthTest: {enabled: true},
        depthMask: false,
        culling: {enabled: false},
        blending: C.BlendingState.ALPHA_BLEND,
    });
    private uniforms = {
        lerp: NaN,
        opacity: 1,
        showDebugBorder: 0,
        mode: 0,
        alpha: 1,
        sampling: 2,
        texSize: new C.Cartesian2(TILE_SIZE, TILE_SIZE),
        cmType: 0,
        cmTex: null as C.Texture | null,
        cmRange: new C.Cartesian2(),
        cmTrunc: new C.Cartesian2(),
        cmUniqueCount: 0,
    };

    //矢量场箭头
    private arrows: VectorFieldArrows;
    private arrowVectors: ArrowVectors | null = null;
    private arrowRequestKey: string | null = null;
    private arrowRequestSeq = 0;
    private arrowDirty = true;
    private arrowBounds: C.BoundingSphere | null = null; //箭头分布范围的包围球(视锥剔除用)

    private constructor(private deps: RasterInstanceDeps) {
        const {source, splitResult, tileScheme, context} = deps;
        this.tileScheme = tileScheme;
        this.fullExtent = splitResult.fullExtent;
        this.baseLevel = splitResult.level; //重投影的level
        this.baseLevelBounds = splitResult.bounds;
        this.baseTileIdSet = new Set(splitResult.tileSplit.map((i) => i.id));
        this.buildPyramid = source.type !== "vector-field" && this.baseLevel > 1; //是否构建金字塔
        this.tileBoundsMap = createTileBoundMap(
            this.baseLevel,
            this.baseLevelBounds,
            tileScheme.lods.slice(-1)[0].level
        );
        this.minLevel = this.buildPyramid ? findMinLevel(this.tileBoundsMap, this.baseLevel) : this.baseLevel;
        //(仅bound范围内)
        this.getTileNode = createVTileTreeWithScheme({
            tileScheme,
            minLevel: this.minLevel,
            maxLevel: this.baseLevel,
        });
        //金字塔内空tile
        this.boundsEmptyTileIdSet = resolveEmptyTileIdInBounds({
            baseLevel: this.baseLevel,
            baseTileIdSet: this.baseTileIdSet,
            minLevel: this.minLevel,
            boundsMap: this.tileBoundsMap,
        });
        //瓦片权重,用于统计加载进度
        this.weightMap = createTileWeightMap(this.baseLevel, this.minLevel);

        this.dummyTexture = new C.Texture({
            context,
            width: 1,
            height: 1,
            source: {width: 1, height: 1, arrayBufferView: new Uint8Array(4)},
            sampler: this.tileSampler,
        });
        this.arrows = new VectorFieldArrows(context, deps.layer);

        this.initBaseScheduler();
        if (this.buildPyramid) this.initPyramid();
    }

    static async create(deps: RasterInstanceDeps) {
        const {source, splitResult, ports} = deps;
        const instance = new RasterRenderInstance(deps);
        instance.worker = await initRasterWorker({
            dataTimes: source.times,
            dataGetter: source.dataGetter,
            ports,
            splitResult,
            type: source.type,
            noDataValue: source.noDataValue,
            col: source.col,
            row: source.row,
            srcExtent: source.extent,
            srcCrs: source.crs,
            outputTexSize: TILE_SIZE,
        });
        if (instance.destroyed) {
            instance.worker.destroy();
            return instance;
        }
        instance.startLoad();
        return instance;
    }

    private log(...args: any[]) {
        this.deps.layer.verbose && console.log(...args);
    }

    private reportError(error: unknown) {
        if (this.destroyed) return;
        this.deps.layer.onError?.(error instanceof Error ? error.message : String(error));
    }

    // ---------- 资源存取 ----------

    private buildTexture(imagebitmap: ImageBitmap) {
        return new C.Texture({
            context: this.deps.context,
            source: imagebitmap,
            flipY: false,
            skipColorSpaceConversion: true,
            sampler: this.tileSampler,
        });
    }

    private disposeResource(item: RasterTileRenderResource) {
        item.imagebitmap.close();
        item.tex.destroy();
    }

    getResource = (tileId: string, time: number, reinsert?: boolean) => {
        const level = this.getTileNode(tileId).z;
        const manager = level === this.baseLevel ? this.baseManager : this.pyramidManager;
        return manager.getResource(tileId, time, reinsert);
    };

    private clearData = (reason: any) => {
        this.baseManager.clear(reason);
        this.pyramidManager.clear(reason);
    };

    // ---------- baseLevel: 由线程投影得到的瓦片 ----------

    private initBaseScheduler() {
        this.baseCache = new LRUCache<RasterTileRenderResource, string>(
            Math.max(this.baseTileIdSet.size * 5, 256),
            {
                onRemove: (cacheResource, key, reason) => {
                    this.recordMap.delete(key);
                    this.disposeResource(cacheResource);
                    this.log("dispose", reason, key);
                },
            }
        );
        this.baseScheduler = asyncTaskScheduler<RasterTileRecord, RasterTileProjectedData>({
            invoke: (record) => {
                record.status = EnumTaskStatus.pending;
                const {key, tileId, time} = record;
                if (!this.baseTileIdSet.has(tileId) || this.emptyKeySet.has(key)) {
                    return Promise.resolve({
                        imagebitmap: null,
                        costTime: 0,
                    } as RasterTileProjectedData);
                } else {
                    return this.worker.getTileDataAtTime(tileId, time);
                }
            },
            onSuccess: (rawResult, record) => {
                const {tileId, time, key} = record;
                const w = rawResult?.worker;
                record.status = EnumTaskStatus.finish;
                if (rawResult?.imagebitmap) {
                    this.baseCache.add(key, {
                        tex: this.buildTexture(rawResult.imagebitmap),
                        range: rawResult.range,
                        imagebitmap: rawResult.imagebitmap,
                    });
                    this.log(
                        `Thread[${w.id}] done:${w.taskId} tile:[${tileId}] time:[${time}] cost [${rawResult.costTime.toFixed(1)}]ms`
                    );
                    record.isEmpty = false;
                } else {
                    this.log(`Thread[${w?.id ?? "main"}] done:${w?.taskId || ""} tile:[${tileId}] time[${time}] isEmpty`);
                    record.isEmpty = true;
                    this.emptyKeySet.add(key);
                }
                if (!this.buildPyramid) return;
                const curRenderLevel = this.tileState?.curRenderLevel;
                if (curRenderLevel !== undefined && curRenderLevel < this.baseLevel) {
                    const {z, x, y} = this.getTileNode(tileId);
                    const parentId = getTileId(z - 1, Math.floor(x / 2), Math.floor(y / 2));
                    this.pyramidManager.addTask({tileId: parentId, time, key: getKey(parentId, time)});
                }
            },
            onError: (error, record) => {
                if (isAbortError(error)) {
                    this.recordMap.delete(record.key);
                    return;
                }
                record.status = EnumTaskStatus.error;
                this.log(`加载 tile [${record.tileId}] at Time [${record.time}] 失败\n`, error);
                this.reportError(`瓦片 ${record.tileId}@${record.time} 加载失败: ${error instanceof Error ? error.message : error}`);
            },
            maxConcurrency: this.deps.ports.length,
        });
    }

    private baseManager = {
        //可能获取任意tile
        getResource: (tileId: string, time: number, reinsert = false) => {
            const key = getKey(tileId, time);
            if (this.boundsEmptyTileIdSet.has(tileId) || this.emptyKeySet.has(key))
                return {ready: true, data: null};
            const record = this.recordMap.get(key);
            const ready = record?.status === EnumTaskStatus.finish;
            if (ready) {
                return {
                    ready,
                    data: this.baseCache.get(key, reinsert),
                };
            } else {
                return {ready: false, data: null as RasterTileRenderResource};
            }
        },
        scheduleTask: (tileIds: string[], eagerTimes: number[], restTimes: number[], ignoreKeys: Set<string>) => {
            tileIds = tileIds.filter((i) => this.baseTileIdSet.has(i));
            this.baseScheduler.updateQueue((running) => {
                const runningMap = running.reduce((res, cur) => {
                    res[cur.desc.key] = 0;
                    return res;
                }, {} as Record<string, number>);
                const todoList = [] as RasterTileRecord[];
                for (
                    let eagerIndex = eagerTimes.length - 1,
                        allTimes = [...eagerTimes, ...restTimes],
                        i = allTimes.length;
                    i--;
                ) {
                    for (let j = tileIds.length; j--; ) {
                        const key = getKey(tileIds[j], allTimes[i]);
                        if (this.emptyKeySet.has(key) || ignoreKeys.has(key)) continue; //空
                        const loaded = this.baseCache.get(key, i <= eagerIndex);
                        if (loaded) continue; //加载完成
                        let record = this.recordMap.get(key);
                        if (!record) {
                            const [tileId, time] = key.split(":");
                            record = {
                                key,
                                tileId,
                                time: +time,
                                status: EnumTaskStatus.none,
                                isEmpty: null,
                            };
                            this.recordMap.set(key, record);
                            todoList.push(record);
                        } else {
                            if (record.status === EnumTaskStatus.error) continue;
                            if (Reflect.has(runningMap, key)) {
                                //正在进行
                                runningMap[key]++;
                            } else {
                                todoList.push(record);
                            }
                        }
                    }
                }
                running.forEach(({desc, cancel}) => {
                    if (runningMap[desc.key] === 0) {
                        cancel && cancel(ReasonMap.lowPriorityTask());
                    }
                });
                return todoList;
            });
        },
        clear: (reason: any) => {
            this.baseCache.clear(reason);
            this.recordMap.clear();
            this.baseScheduler.clear(reason);
        },
    };

    // ---------- 非baseLevel: 由4个子瓦片GPU降采样合成的金字塔 ----------

    private initPyramid() {
        //构建金字塔
        for (let z = this.baseLevel - 1; z >= this.minLevel; z--) {
            const rangeTileCount = this.tileBoundsMap[z].count;
            this.pyramidCache[z] = new LRUCache<RasterTileRenderResource, string>(
                rangeTileCount * 5 * Math.pow(2, this.baseLevel - z),
                {
                    onRemove: (cacheResource, key, reason) => {
                        this.disposeResource(cacheResource);
                        this.log("dispose", reason, key);
                    },
                }
            );
        }
        this.pyramidIdle = idleSyncTaskScheduler<DownSamplingTaskDesc, {done: number}>({
            beforeRun: (state) => {
                state.done = 0;
            },
            invoke: ({tileId, time, key}, state) => {
                const {z, parent} = this.getTileNode(tileId);
                const childResource = this.checkTileChildren(tileId, time);
                if (!childResource.ready) return;
                if (childResource.data.every((i) => !i)) {
                    this.emptyKeySet.add(key);
                    this.log(`downsampling tile [${tileId}] at time [${time}] isEmpty`);
                } else {
                    const now = performance.now();
                    const result = downSamplingImageBitmap(
                        childResource.data as RasterTileRenderResource[],
                        TILE_SIZE,
                        this.isUniqueMapping
                    );
                    const costTime = (performance.now() - now).toFixed(2);
                    this.log(`downsampling tile [${tileId}] as time [${time}] cost [${costTime}]ms`);
                    this.pyramidCache[z].add(key, {
                        ...result,
                        tex: this.buildTexture(result.imagebitmap),
                    });
                    state.done++;
                }
                //例如z = 11, 当前渲染第10级, 4个11级合并成一个10级
                const curRenderLevel = this.tileState?.curRenderLevel;
                if (curRenderLevel !== undefined && z > curRenderLevel) {
                    this.pyramidIdle!.add([
                        {
                            tileId: parent.id,
                            time,
                            key: getKey(parent.id, time),
                        },
                    ]);
                }
            },
            afterRun: (state) => {
                state.done && this.deps.viewer.scene.requestRender();
            },
            idleRequestOptions: {timeout: 300},
        });
    }

    private checkTileChildren(parentId: string, time: number) {
        const {children} = this.getTileNode(parentId);
        const resources = children.map((child) => {
            if (child.z === this.baseLevel) {
                return this.baseManager.getResource(child.id, time);
            } else {
                return this.pyramidManager.getResource(child.id, time);
            }
        });
        const allReady = resources.every((i) => i.ready);
        if (!allReady) {
            return {ready: false, data: null};
        } else {
            return {ready: true, data: resources.map((i) => i.data)};
        }
    }

    private pyramidManager = {
        getResource: (tileId: string, time: number, reinsert = false) => {
            const key = getKey(tileId, time);
            if (this.boundsEmptyTileIdSet.has(tileId) || this.emptyKeySet.has(key))
                return {ready: true, data: null};
            const {z} = this.getTileNode(tileId);
            const cache = this.pyramidCache[z];
            if (!cache) return {ready: false, data: null};
            const data = cache.get(key, reinsert);
            return data ? {ready: true, data} : {ready: false, data: null};
        },
        cancelTaskInTimes: (times: number[]) => {
            const cancels = new Set(times);
            this.pyramidIdle?.applyFilter(({time}) => cancels.has(time));
        },
        scheduleTask: (level: number, tileIds: string[], eagerTimes: number[], restTimes: number[]) => {
            this.pyramidIdle?.applyFilter(({tileId}) => this.getTileNode(tileId).z < level);

            //已经完成的或者空瓦片, 用于剔除baseLevel子节点
            const readyMap = new Map<string /*tileId*/, number[] /*times*/>();
            const markReady = (tileId: string, time: number) => {
                if (!readyMap.has(tileId)) readyMap.set(tileId, []);
                readyMap.get(tileId)!.push(time);
            };
            const ready = (tileId: string, time: number) =>
                this.emptyKeySet.has(getKey(tileId, time)) || !!this.pyramidCache[level]?.has(getKey(tileId, time));

            const curTaskList = [] as DownSamplingTaskDesc[];
            //eagers 立刻需要渲染的瓦片
            for (let i = tileIds.length, before = eagerTimes[0], after = eagerTimes[1]; i--; ) {
                const id = tileIds[i];
                const key1 = getKey(id, before);
                const key2 = getKey(id, after);
                const ready1 = ready(id, before);
                const ready2 = ready(id, after);
                //2个时刻都完成才能渲染
                if (ready1 && ready2) {
                    //若2个都完成了, 使用当前级别的瓦片渲染, 该tile的子tile不需要加载
                    markReady(id, before);
                    markReady(id, after);
                } else {
                    !ready2 && curTaskList.push({tileId: id, time: after, key: key2});
                    !ready1 && curTaskList.push({tileId: id, time: before, key: key1});
                }
            }
            //rest 后续可能渲染的瓦片
            for (let i = restTimes.length; i--; ) {
                for (let j = tileIds.length; j--; ) {
                    const id = tileIds[j],
                        time = restTimes[i],
                        key = getKey(id, time);
                    if (ready(id, time)) {
                        //不是立即渲染, 对于完成的tile, 子tile无需加载
                        markReady(id, time);
                    } else {
                        curTaskList.push({tileId: id, time, key});
                    }
                }
            }
            this.pyramidIdle?.add(curTaskList);
            return Array.from(readyMap.entries());
        },
        addTask: (desc: DownSamplingTaskDesc) => {
            const {tileId, key} = desc;
            if (this.emptyKeySet.has(key)) return;
            const {z} = this.getTileNode(tileId);
            const cache = this.pyramidCache[z];
            if (!cache || cache.get(key, false)) return;
            this.pyramidIdle!.add([desc]);
        },
        clear: (reason: any) => {
            this.pyramidIdle?.clear();
            for (let z = this.minLevel; z < this.baseLevel; z++) {
                this.pyramidCache[z]?.clear(reason);
            }
        },
    };

    // ---------- 调度 ----------

    //是否需要加载瓦片: 矢量场仅在显示背景时才需要瓦片, 箭头直接采样源数据
    private tilesNeeded() {
        return this.sourceType !== "vector-field" || this.backgroundVisible();
    }

    private get sourceType() {
        return this.deps.source.type;
    }

    private backgroundVisible() {
        const opts = this.deps.layer.renderOpts;
        return opts?.type === "vector-field" && opts.background && !!this.deps.layer.colorMapping.getData();
    }

    private scheduleFetch = rafThrottle(() => {
        if (!this.loading || !this.timeState || !this.tileState) return;
        if (!this.tilesNeeded()) return;
        const {eagerTimes, restTimes} = this.timeState;
        const {curRenderLevel, curRenderLevelTileIds, curBaseLevelTileIds} = this.tileState;
        if (!eagerTimes.length && !restTimes.length) return;
        if (!curRenderLevelTileIds.length && !curBaseLevelTileIds.length) return;

        const ignoreBaseLevelTaskKeySet = new Set<string>();
        if (this.buildPyramid && curRenderLevel < this.baseLevel) {
            const readyParents = this.pyramidManager.scheduleTask(
                curRenderLevel,
                curRenderLevelTileIds,
                eagerTimes,
                restTimes
            );
            readyParents.forEach(([readyTileId, readyTimes]) => {
                const node = this.getTileNode(readyTileId);
                const arr = [...node.children];
                while (arr.length) {
                    const item = arr.pop()!;
                    if (item.z === this.baseLevel) {
                        readyTimes.forEach((t) => ignoreBaseLevelTaskKeySet.add(getKey(item.id, t)));
                    } else {
                        arr.push(...item.children);
                    }
                }
            });
        }
        this.baseManager.scheduleTask(curBaseLevelTileIds, eagerTimes, restTimes, ignoreBaseLevelTaskKeySet);
    });

    setTime(seek = false) {
        if (!this.loading) return;
        this.updateSeekWindow(seek);
        this.handleTimeChange();
        this.arrowDirty = true;
    }
    //当前时间变化: 计算前后两帧与预加载帧, 并按需取消/安排任务
    private handleTimeChange() {
        const layer = this.deps.layer;
        const source = this.deps.source;
        if (!source.isSingle && (isNaN(layer.curTime) || isNil(layer.curTime))) {
            this.timeState = null;
            return;
        }
        const times = source.times;
        const oldEagerTimes = this.timeState?.eagerTimes || [];
        const oldRestTimes = this.timeState?.restTimes || [];
        const curTime = clamp(layer.curTime, source.minTime, source.maxTime);
        let timeIndexSet: Set<number>;
        let beforeIndex: number, afterIndex: number;
        if (source.isSingle) {
            beforeIndex = afterIndex = 0;
            timeIndexSet = new Set([0]);
        } else {
            const result = getFramePrediction({
                times,
                curTime,
                preload: layer.preload,
            });
            beforeIndex = result.beforeIndex;
            afterIndex = result.afterIndex;
            timeIndexSet = this.resumeTimer === undefined ? result.timeIndexSet : new Set<number>();
        }
        timeIndexSet.delete(beforeIndex);
        timeIndexSet.delete(afterIndex);
        const eagerTimes = [times[beforeIndex], times[afterIndex]];
        const restTimes = Array.from(timeIndexSet)
            .sort((a, b) => a - b)
            .map((i) => times[i]);
        const {only1, both, only2} = diffAscArrays(
            [...oldEagerTimes, ...oldRestTimes],
            [...eagerTimes, ...restTimes]
        );
        const shouldDelay = !both.length && this.resumeTimer === undefined;
        const timeIndexChange = !this.timeState || only1.length || only2.length;
        this.timeState = {
            curTime,
            beforeIndex,
            afterIndex,
            eagerTimes,
            restTimes,
        };
        if (!timeIndexChange) return;
        if (only1.length) {
            //取消任务
            this.buildPyramid && this.pyramidManager.cancelTaskInTimes(only1);
            this.worker.cancelFrameAndTaskAtTimes(only1, ReasonMap.timeOutOfRange());
        }
        if (this.delayTimer) clearTimeout(this.delayTimer);
        if (shouldDelay) {
            //新旧时间没有交集, 延迟调度以等待时间稳定
            this.delayTimer = setTimeout(() => {
                this.delayTimer = undefined;
                this.scheduleFetch();
            }, 300);
        } else {
            this.delayTimer = undefined;
            this.scheduleFetch();
        }
    }

    //相机变化: 计算当前可视的渲染瓦片(替代 ArcGIS 的 self.tiles)
    private syncView(frameState: {camera: C.Camera; context: C.Context; pixelRatio: number}) {
        const {camera} = frameState;
        //pickEllipsoid 使用画布的 CSS 像素坐标(1.132 的 frameState 上没有 drawingBufferWidth/Height)
        const canvas = this.deps.viewer.canvas;
        const width = canvas.clientWidth || frameState.context.drawingBufferWidth / frameState.pixelRatio;
        const height = canvas.clientHeight || frameState.context.drawingBufferHeight / frameState.pixelRatio;
        const size = `${width}/${height}/${frameState.pixelRatio}`;
        const sameCamera =
            this.view &&
            size === this.lastSize &&
            C.Matrix4.equals(camera.viewMatrix, this.lastViewMatrix) &&
            C.Matrix4.equals(camera.frustum.projectionMatrix, this.lastProjectionMatrix);
        this.viewChanged = !sameCamera;
        if (sameCamera) return;
        this.lastSize = size;
        C.Matrix4.clone(camera.viewMatrix, this.lastViewMatrix);
        C.Matrix4.clone(camera.frustum.projectionMatrix, this.lastProjectionMatrix);
        const view = computeCameraViewState(camera, width, height, this.tileScheme.lods);
        //相机/画布处于过渡状态时保留上一次的可视范围
        if (!Number.isFinite(view.level)) return;
        this.view = view;
        this.handleTilesChange();
    }

    private handleTilesChange() {
        const rect = this.view?.rect;
        const state = this.tileState;
        const level = clamp(this.view!.level, this.minLevel, this.baseLevel);
        const ids = [] as string[];
        if (rect) {
            //粗略的过滤掉bounds外的
            const [xmin, xmax, ymin, ymax] = this.tileBoundsMap[level].bounds;
            const lod = this.tileScheme.lods.find((i) => i.level === level);
            const tileWidth = this.tileScheme.size[0] * lod.resolution;
            const tileHeight = this.tileScheme.size[1] * lod.resolution;
            const {x: ox, y: oy} = this.tileScheme.origin;
            const x0 = Math.max(Math.floor((rect.xmin - ox) / tileWidth), xmin);
            const x1 = Math.min(Math.floor((rect.xmax - ox) / tileWidth), xmax);
            const y0 = Math.max(Math.floor((oy - rect.ymax) / tileHeight), ymin);
            const y1 = Math.min(Math.floor((oy - rect.ymin) / tileHeight), ymax);
            for (let x = x0; x <= x1; x++) {
                for (let y = y0; y <= y1; y++) {
                    const id = getTileId(level, x, y);
                    if (!this.boundsEmptyTileIdSet.has(id)) ids.push(id);
                }
            }
        }
        if (state && state.curRenderLevel === level && sameIds(state.curRenderLevelTileIds, ids)) {
            state.renderExtent = rect!;
            return;
        }
        if (!ids.length) {
            this.tileState = null;
            return;
        }
        //按离视图中心由近到远排序, 加载时优先
        const [cx, cy] = rectCenter(rect!);
        const dirCache = {} as Record<string, number>;
        ids.sort((a, b) => {
            const na = this.getTileNode(a);
            const nb = this.getTileNode(b);
            const dira = dirCache[a] ?? (dirCache[a] = Math.abs(na.cx - cx) + Math.abs(na.cy - cy));
            const dirb = dirCache[b] ?? (dirCache[b] = Math.abs(nb.cx - cx) + Math.abs(nb.cy - cy));
            return dira - dirb;
        });
        let curBaseLevelTileIds: string[];
        if (level === this.baseLevel) {
            curBaseLevelTileIds = ids;
        } else {
            //找出覆盖这些瓦片的baseLevel子瓦片
            curBaseLevelTileIds = [];
            const inputs = [...ids];
            while (inputs.length) {
                const node = this.getTileNode(inputs.pop()!);
                const children = getChildrenTiles(node.z, node.x, node.y).map((i) => getTileId(i.z, i.x, i.y));
                if (node.z === this.baseLevel - 1) {
                    curBaseLevelTileIds.push(...children);
                } else {
                    inputs.push(...children);
                }
            }
            curBaseLevelTileIds.reverse();
        }
        this.tileState = {
            version: ++this.tilesVersion,
            curRenderLevel: level,
            curRenderLevelTileIds: ids,
            curBaseLevelTileIds,
            renderExtent: rect!,
        };
        this.scheduleFetch();
    }

    private startLoad() {
        if (this.loading) return;
        this.loading = true;
        this.handleTimeChange();
    }

    private stopLoad() {
        this.loading = false;
        this.updateSeekWindow(false);
    }
    //切换唯一值编码(唯一值色带): 已缓存的瓦片需要按新编码重新投影
    async toggleUniqueCodeMapping(enable: boolean, codeMap: Map<number, number> | null) {
        this.timeState = null;
        this.isUniqueMapping = enable;
        this.stopLoad();
        this.clearData(ReasonMap.codeMapChange());
        await this.worker.toggleUniqueCodeMapping(enable, codeMap ?? new Map());
        if (this.destroyed) return;
        this.startLoad();
    }

    getLoadStat(t: number) {
        if (!this.timeState || !this.tileState) return 0;
        const {minTime, maxTime, times} = this.deps.source;
        t = clamp(t, minTime, maxTime);
        const [beforeIndex, afterIndex] = findIntervalIndexThatValueIn(times, t);
        const beforeTime = times[beforeIndex],
            afterTime = times[afterIndex];
        const {curRenderLevel, curRenderLevelTileIds} = this.tileState;
        if (!curRenderLevelTileIds.length) return 0;
        const total = curRenderLevelTileIds.length * this.weightMap[curRenderLevel];
        let ready = 0;
        const viewportTiles = [...curRenderLevelTileIds];
        for (let i = 0; i < viewportTiles.length; i++) {
            const tileId = viewportTiles[i];
            const node = this.getTileNode(tileId);
            const s1 = this.getResource(tileId, beforeTime);
            const s2 = this.getResource(tileId, afterTime);
            if (s1.ready && s2.ready) {
                ready += this.weightMap[node.z];
            } else {
                const children = node.children;
                children && viewportTiles.push(...children.map((i) => i.id));
            }
        }
        return ready / total;
    }

    // ---------- 渲染 ----------

    //当前时刻可渲染的瓦片: 同一级的瓦片若未就绪则向下级回退(金字塔未合成时用子瓦片)
    private collectRenderTiles(): RasterRenderResources | null {
        if (!this.timeState || !this.tileState) return null;
        const {curTime, beforeIndex, afterIndex} = this.timeState;
        if (isNil(beforeIndex) || isNaN(beforeIndex) || isNil(afterIndex) || isNaN(afterIndex)) return null;
        const {curRenderLevelTileIds} = this.tileState;
        if (!curRenderLevelTileIds?.length) return null;
        const curVTiles = curRenderLevelTileIds.map((i) => this.getTileNode(i));
        const {times, isSingle} = this.deps.source;
        const beforeTime = times[beforeIndex],
            afterTime = times[afterIndex];
        const percent = isSingle ? 0 : (curTime - beforeTime) / (afterTime - beforeTime);
        const recursionFind = (vt: VTileNode): RenderTile[] => {
            const {z, id} = vt;
            const s1 = this.getResource(id, beforeTime);
            const s2 = this.getResource(id, afterTime);
            const key1 = getKey(id, beforeTime);
            const key2 = getKey(id, afterTime);
            const tile = (data1: RasterTileRenderResource | null, data2: RasterTileRenderResource | null): RenderTile => ({
                id: vt.id,
                vTileNode: vt,
                data1,
                data2,
                key1,
                key2,
            });
            if (isSingle) {
                if (s1.ready) return s1.data ? [tile(s1.data, null)] : [];
            } else {
                if (s1.ready && s2.ready) {
                    return s1.data || s2.data ? [tile(s1.data, s2.data)] : [];
                } else {
                    if (s1.ready && s1.data && percent < EPSILON) return [tile(s1.data, null)];
                    if (s2.ready && s2.data && 1 - percent < EPSILON) return [tile(null, s2.data)];
                }
            }
            if (z < this.baseLevel) {
                //继续找子节点
                return vt.children.map((child) => recursionFind(child)).flat();
            } else {
                return [];
            }
        };
        const renderTiles = curVTiles.map((vt) => recursionFind(vt)).flat();
        return renderTiles.length
            ? {
                renderTiles,
                percent,
            }
            : null;
    }

    private getProgram(classBreakCount: number) {
        const key = classBreakCount.toFixed(1);
        let program = this.programs.get(key);
        if (!program) {
            program = C.ShaderProgram.fromCache({
                context: this.deps.context,
                vertexShaderSource: TILE_VERTEX_SHADER,
                fragmentShaderSource: TILE_FRAGMENT_SHADER.replace("__CLASS_BREAK_COUNT__", key),
                attributeLocations: {positionHigh: 0, positionLow: 1, st: 2},
            });
            this.programs.set(key, program);
        }
        return program;
    }

    private acquireHolder(node: VTileNode): TileHolder {
        let holder = this.holders.get(node.id);
        if (holder) {
            //更新LRU顺序
            this.holders.delete(node.id);
            this.holders.set(node.id, holder);
            return holder;
        }
        const geometry = buildTileGeometry(this.deps.context, node);
        holder = {
            geometry,
            key1: "",
            key2: "",
            tex1: null,
            tex2: null,
            decode1: new C.Cartesian4(),
            decode2: new C.Cartesian4(),
            enable: new C.Cartesian2(),
            command: null as unknown as C.DrawCommand,
        };
        const h = holder;
        const uniforms = this.uniforms;
        h.command = new C.DrawCommand({
            owner: this.deps.layer,
            pass: C.Pass.TRANSLUCENT,
            primitiveType: C.PrimitiveType.TRIANGLES,
            vertexArray: geometry.vertexArray,
            count: geometry.count,
            shaderProgram: this.getProgram(0),
            renderState: this.renderState,
            boundingVolume: geometry.boundingVolume,
            uniformMap: {
                u_tex1: () => h.tex1 ?? this.dummyTexture,
                u_tex2: () => h.tex2 ?? this.dummyTexture,
                u_decode1: () => h.decode1,
                u_decode2: () => h.decode2,
                u_enable: () => h.enable,
                u_texSize: () => uniforms.texSize,
                u_lerp: () => uniforms.lerp,
                u_mode: () => uniforms.mode,
                u_alpha: () => uniforms.alpha,
                u_opacity: () => uniforms.opacity,
                u_sampling: () => uniforms.sampling,
                u_showDebugBorder: () => uniforms.showDebugBorder,
                u_cmType: () => uniforms.cmType,
                u_cmTex: () => uniforms.cmTex ?? this.dummyTexture,
                u_cmRange: () => uniforms.cmRange,
                u_cmTrunc: () => uniforms.cmTrunc,
                u_cmUniqueCount: () => uniforms.cmUniqueCount,
            },
        });
        this.holders.set(node.id, holder);
        while (this.holders.size > HOLDER_CAPACITY) {
            const oldest = this.holders.keys().next().value;
            this.holders.get(oldest)!.geometry.vertexArray.destroy();
            this.holders.delete(oldest);
        }
        return holder;
    }

    private renderTiles(frameState: {commandList: C.DrawCommand[]}) {
        const layer = this.deps.layer;
        const opts = layer.renderOpts;
        if (!opts) return;
        const isVector = this.sourceType === "vector-field";
        if (isVector && !this.backgroundVisible()) return;
        const cm = layer.colorMapping.getData();
        if (!cm) return;
        const resource = this.collectRenderTiles();
        if (!resource) return;
        const u = this.uniforms;
        u.lerp = resource.percent;
        u.opacity = layer.opacity;
        u.showDebugBorder = layer.showDebugBorder ? 1 : 0;
        u.mode = isVector ? 1 : 0;
        u.alpha = (opts as VectorFieldRenderOpts).backgroundAlpha ?? 1;
        //矢量场背景沿用原版合并着色器的线性采样
        u.sampling = !isVector && (opts as RasterSimpleRenderOpts).renderSampling === "nearest" ? 1 : 2;
        u.cmType = ColorMappingTypeCode[cm.type];
        u.cmTex = cm.texture;
        const [truncHead, truncTail] = (cm as {trunc?: boolean[]}).trunc ?? [false, false];
        u.cmTrunc.x = truncHead ? 1 : 0;
        u.cmTrunc.y = truncTail ? 1 : 0;
        if (cm.type === "gradient") {
            const range = cm.valueRange || (opts as VectorFieldRenderOpts).valueRange || [0, 1];
            u.cmRange.x = range[0];
            u.cmRange.y = range[1];
        } else if (cm.type === "unique-value") {
            u.cmUniqueCount = cm.codeMap.size;
        }
        const program = this.getProgram(cm.type === "class-break" ? cm.breaks : 0);
        for (const tile of resource.renderTiles) {
            const holder = this.acquireHolder(tile.vTileNode);
            holder.command.shaderProgram = program;
            if (holder.key1 !== tile.key1 || holder.key2 !== tile.key2) {
                holder.key1 = tile.key1;
                holder.key2 = tile.key2;
                holder.tex1 = tile.data1?.tex ?? null;
                holder.tex2 = tile.data2?.tex ?? null;
                const range1 = tile.data1?.range ?? [0, 0, 0, 0];
                const range2 = tile.data2?.range ?? [0, 0, 0, 0];
                holder.decode1.x = range1[0] ?? 0;
                holder.decode1.y = range1[1] ?? 0;
                holder.decode1.z = range1[2] ?? 0;
                holder.decode1.w = range1[3] ?? 0;
                holder.decode2.x = range2[0] ?? 0;
                holder.decode2.y = range2[1] ?? 0;
                holder.decode2.z = range2[2] ?? 0;
                holder.decode2.w = range2[3] ?? 0;
                holder.enable.x = tile.data1 ? 1 : 0;
                holder.enable.y = tile.data2 ? 1 : 0;
            }
            frameState.commandList.push(holder.command);
        }
    }

    // ---------- 矢量场箭头 ----------

    private getArrowStyle(): ArrowStyle | null {
        const layer = this.deps.layer;
        const opts = layer.renderOpts as VectorFieldRenderOpts | null;
        const arrowTex = layer.arrowTexture;
        if (this.sourceType !== "vector-field" || !opts || opts.type !== "vector-field") return null;
        if (!opts.showArrow || !arrowTex || !opts.gap) return null;
        const size = normalizeArrowSize(opts.arrowSize);
        const valueRange = (size.valueRange || opts.valueRange) as [number, number] | undefined;        if (!valueRange) return null;
        const cm = layer.colorMapping.getData();
        const colorMappingReady = !!cm && (cm.type !== "gradient" || !!cm.valueRange || !!opts.valueRange);
        let colorFor: (value: number) => Rgba | null;
        let useImageColor = false;
        if (opts.enableArrowColorMapping && colorMappingReady) {
            const lookup = createCpuColorLookup(
                cm as GradientColorMappingData | ClassBreakColorMappingData,
                opts.valueRange
            );
            //与着色器一致: 映射色的透明度由箭头图片决定
            colorFor = (value) => {
                const color = lookup(value);
                return color ? [color[0], color[1], color[2], 255] : null;
            };
        } else if (opts.arrowDefaultColor) {
            const {r, g, b} = parseColor(opts.arrowDefaultColor);
            colorFor = () => [r, g, b, 255];
        } else {
            useImageColor = true;
            colorFor = () => [255, 255, 255, 255];
        }
        return {
            texture: arrowTex.texture,
            aspect: arrowTex.aspect,
            useImageColor,
            gap: opts.gap,
            opacity: layer.opacity,
            sizeRange: size.sizeRange,
            valueRange,
            colorFor,
        };
    }

    private updateArrows() {
        const style = this.getArrowStyle();
        this.arrows.setStyle(style);
        if (!style || !this.deps.layer.show) {
            this.arrows.setInstances(EMPTY_INSTANCES);
            this.arrowBounds = null;
            return;
        }
        const {timeState, view} = this;
        if (!timeState || !view?.rect) return;
        const rect = extentIntersection(view.rect, this.fullExtent);
        if (!rect) {
            this.arrows.setInstances(EMPTY_INSTANCES);
            this.arrowBounds = null;
            return;
        }
        this.arrowBounds = boundsOfExtent(rect, this.arrowBounds);
        const times = this.deps.source.times;
        const t1 = times[timeState.beforeIndex],
            t2 = times[timeState.afterIndex];
        //网格原点固定在Web墨卡托原点: 平移时箭头相对地面不动
        let spacing = (style.gap * view.metersPerPixel) / Math.max(Math.cos(view.centerLatitude), 1e-3);
        let x0 = 0,
            y0 = 0,
            cols = 0,
            rows = 0;
        for (;;) {
            x0 = Math.floor(rect.xmin / spacing) - 1;
            y0 = Math.floor(rect.ymin / spacing) - 1;
            cols = Math.floor(rect.xmax / spacing) + 2 - x0;
            rows = Math.floor(rect.ymax / spacing) + 2 - y0;
            if (cols * rows <= MAX_ARROW_SAMPLES || cols <= 1 || rows <= 1) break;
            spacing *= 2;
        }
        const key = `${t1}|${t2}|${spacing.toExponential(4)}|${x0}|${y0}|${cols}|${rows}`;
        const vectors = this.arrowVectors;
        if (vectors?.key !== key) {
            if (this.arrowRequestKey !== key) this.requestArrowVectors(key, x0, y0, cols, rows, spacing, t1, t2);
            return;
        }
        if (this.arrowDirty || this.viewChanged) {
            this.arrowDirty = false;
            this.arrows.setInstances(this.buildArrowInstances(vectors, timeState, style));
        }
    }

    private requestArrowVectors(
        key: string,
        x0: number,
        y0: number,
        cols: number,
        rows: number,
        spacing: number,
        t1: number,
        t2: number
    ) {
        const seq = ++this.arrowRequestSeq;
        this.arrowRequestKey = key;
        const points = new Float64Array(cols * rows * 2);
        let k = 0;
        for (let j = 0; j < rows; j++) {
            for (let i = 0; i < cols; i++) {
                points[k++] = (x0 + i) * spacing;
                points[k++] = (y0 + j) * spacing;
            }
        }
        const finish = () => {
            if (seq === this.arrowRequestSeq) this.arrowRequestKey = null;
        };
        Promise.all([this.worker.sampleVectors(points, t1), this.worker.sampleVectors(points, t2)])
            .then(([v1, v2]) => {
                finish();
                if (this.destroyed || seq !== this.arrowRequestSeq) return;
                this.arrowVectors = {key, points, v1, v2};
                this.arrowDirty = true;
            })
            .catch((error) => {
                finish();
                if (!isAbortError(error)) this.reportError(error);
            });
    }

    private buildArrowInstances(vectors: ArrowVectors, timeState: TimeState, style: ArrowStyle) {
        const {points, v1, v2} = vectors;
        const times = this.deps.source.times;
        const t1 = times[timeState.beforeIndex],
            t2 = times[timeState.afterIndex];
        const percent = t1 === t2 ? 0 : (timeState.curTime - t1) / (t2 - t1);
        const camera = this.deps.viewer.camera;
        const frustum = camera.frustum as C.PerspectiveFrustum;
        const tanHalf = Math.tan((Number.isFinite(frustum.fovy) ? frustum.fovy : C.Math.toRadians(60)) / 2);
        const near = Math.max(frustum.near ?? 1, 0.1);
        const height = this.deps.viewer.canvas.clientHeight || 1;
        const camPos = camera.positionWC;
        const viewDir = camera.directionWC;
        const data = new Float32Array((points.length / 2) * ARROW_INSTANCE_STRIDE);
        const position = new C.Cartesian3();
        const normal = new C.Cartesian3();
        const east = new C.Cartesian3();
        const north = new C.Cartesian3();
        const direction = new C.Cartesian3();
        const left = new C.Cartesian3();
        const offset = new C.Cartesian3();
        const encoded = new C.EncodedCartesian3();
        let n = 0;
        for (let i = 0; i < points.length; i += 2) {
            const u = v1[i] + (v2[i] - v1[i]) * percent;
            const v = v1[i + 1] + (v2[i + 1] - v1[i + 1]) * percent;
            if (!Number.isFinite(u) || !Number.isFinite(v) || (u === 0 && v === 0)) continue;
            const [lon, lat] = mercatorToLonLat(points[i], points[i + 1]);
            C.Cartesian3.fromRadians(lon, lat, 0, ellipsoid, position);
            ellipsoid.geodeticSurfaceNormal(position, normal);
            C.Cartesian3.cross(C.Cartesian3.UNIT_Z, normal, east);
            C.Cartesian3.normalize(east, east);
            C.Cartesian3.cross(normal, east, north);
            //流速(u东, v北)在当地切平面上的方向
            C.Cartesian3.multiplyByScalar(east, u, direction);
            C.Cartesian3.multiplyByScalar(north, v, north);
            C.Cartesian3.add(direction, north, direction);
            const speed = Math.hypot(u, v);
            C.Cartesian3.normalize(direction, direction);
            //流向左侧
            C.Cartesian3.cross(normal, direction, left);
            const color = style.colorFor(speed);
            if (!color) continue;
            //按该点深度换算地面分辨率, 使箭头保持设定的屏幕像素尺寸
            C.Cartesian3.subtract(position, camPos, offset);
            const depth = Math.max(C.Cartesian3.dot(offset, viewDir), near);
            const metersPerPixel = (2 * depth * tanHalf) / height;
            const size = mappingSize(speed, style.sizeRange, style.valueRange) * metersPerPixel;
            C.EncodedCartesian3.fromCartesian(position, encoded);
            let o = n * ARROW_INSTANCE_STRIDE;
            data[o++] = encoded.high.x;
            data[o++] = encoded.high.y;
            data[o++] = encoded.high.z;
            data[o++] = encoded.low.x;
            data[o++] = encoded.low.y;
            data[o++] = encoded.low.z;
            data[o++] = direction.x;
            data[o++] = direction.y;
            data[o++] = direction.z;
            data[o++] = left.x;
            data[o++] = left.y;
            data[o++] = left.z;
            data[o++] = size;
            data[o++] = color[0] / 255;
            data[o++] = color[1] / 255;
            data[o++] = color[2] / 255;
            data[o] = color[3] / 255;
            n++;
        }
        return n === points.length / 2 ? data : data.subarray(0, n * ARROW_INSTANCE_STRIDE);
    }

    // ---------- 生命周期 ----------

    update(frameState: C.FrameState) {
        if (this.destroyed) return;
        this.syncView(frameState);
        this.updateArrows();
        if (!this.deps.layer.show || !frameState.passes.render) return;
        if (this.arrowBounds) this.arrows.update(frameState, this.arrowBounds);
        this.renderTiles(frameState);
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.stopLoad();
        this.arrowRequestSeq++;
        this.scheduleFetch.cancel();
        if (this.delayTimer) clearTimeout(this.delayTimer);
        this.clearData(ReasonMap.dataSourceChange());
        this.pyramidIdle?.clear();
        this.worker?.destroy();
        this.holders.forEach((holder) => holder.geometry.vertexArray.destroy());
        this.holders.clear();
        this.programs.forEach((program) => program.destroy());
        this.arrows.destroy();
        this.dummyTexture.destroy();
    }

    private lastSeek = -Infinity;
    private resumeTimer?: ReturnType<typeof setTimeout>;

    // 仅连续手动定位收窄窗口；播放、重置、停止加载时立即退出。
    private updateSeekWindow(seek: boolean) {
        const now = performance.now();
        const rapid = seek && (this.resumeTimer !== undefined || now - this.lastSeek < 120);
        this.lastSeek = seek ? now : -Infinity;
        clearTimeout(this.resumeTimer);
        this.resumeTimer = undefined;
        if (!rapid) return;
        this.resumeTimer = setTimeout(() => {
            this.resumeTimer = undefined;
            this.lastSeek = -Infinity;
            if (this.loading && !this.destroyed) this.handleTimeChange();
        }, 180);
    }
}

function normalizeArrowSize(size: VectorFieldRenderOpts["arrowSize"]): {valueRange: number[] | null; sizeRange: [number, number]} {
    if (typeof size === "number") return {valueRange: null, sizeRange: [size, size]};
    if (Array.isArray(size)) return {valueRange: null, sizeRange: [size[0], size[1]]};
    return {valueRange: size?.valueRange ?? null, sizeRange: [size?.sizeRange?.[0] ?? 20, size?.sizeRange?.[1] ?? 40]};
}
