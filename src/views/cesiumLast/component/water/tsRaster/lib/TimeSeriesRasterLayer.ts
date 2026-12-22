import * as C from "cesium";
import {ColorMappingData, PreloadOpts} from "./common";
import {buildColorMappingData} from "./color-mapping-data";
import {ColorMapping} from "./color-mapping";
import {checkRasterSource, loadImage} from "./misc";
import {RasterTileSplitResult, RequestRasterWorkerType} from "./raster-messages";
import {RasterRenderInstance} from "./raster-instance";
import {RasterRenderOpts} from "./render-opts";
import {ArrugatorOutput} from "./reproject-split";
import {createWebMercatorTileScheme, TileScheme} from "./tile-scheme";
import {TimeSeriesRasterSource} from "./types";
import {WEB_MERCATOR_RADIUS} from "./crs";
import {RasterWorkerPool} from "./worker";

export type LayerDebugData = {
    tileSplit: RasterTileSplitResult["tileSplit"];
    projectData: ArrugatorOutput | null;
};

export interface TimeSeriesRasterLayerOptions {
    workerCount?: number; //栅格线程数
    tileScheme?: TileScheme;
}

//色带映射管理: 色带变化时异步构建纹理; 切入/切出唯一值色带时需要通知瓦片重新编码
type HostData = ColorMappingData & {enable?: boolean; src?: ColorMapping};

export class ColorMappingHost {
    private data: HostData | null = null;
    private noUniqueActive = false; //uniqueMapping时，是否没有激活的
    private building = false;
    private destroyed = false;

    constructor(
        private context: C.Context,
        private onToggleUnique: (enable: boolean, codeMap: Map<number, number> | null) => Promise<void>,
        private onError: (error: unknown) => void
    ) {}

    //每帧同步: 映射对象变化则异步构建
    sync(mapping: ColorMapping | undefined | null) {
        if (this.destroyed) return;
        if (mapping === (this.data?.src as ColorMapping | undefined)) {
            if (this.data) this.data.enable = true;
            return;
        }
        if (!mapping) {
            if (this.data) this.data.enable = false;
            return;
        }
        if (!this.building) {
            this.building = true;
            this.handleColorMappingChange(mapping)
                .catch(this.onError)
                .finally(() => {
                    this.building = false;
                });
        }
    }

    getData(): ColorMappingData | null {
        if (!this.data || this.noUniqueActive) return null;
        if (this.data.enable !== true) return null;
        return this.data;
    }

    //当前生效的唯一值编码表(未启用唯一值时为 null)
    getUniqueCode(): Map<number, number> | null {
        const data = this.data;
        if (!data || this.noUniqueActive || data.enable !== true || data.type !== "unique-value") return null;
        return data.codeMap;
    }

    destroy() {
        this.destroyed = true;
        this.data?.texture.destroy();
        this.data = null;
    }

    private async handleColorMappingChange(mapping: ColorMapping) {
        if (mapping === this.data?.src) {
            if (this.data) this.data.enable = true;
            return;
        }
        const oldData = this.data;
        const newData: HostData = await buildColorMappingData(this.context, mapping);
        if (this.destroyed) {
            newData.texture.destroy();
            return;
        }
        if (newData.type === "unique-value" && !newData.hasShowCode) {
            this.noUniqueActive = true;
            return;
        }
        this.noUniqueActive = false;
        const newType = newData.type;
        const oldType = oldData?.type;
        const isUniqueNow = newType === "unique-value";
        //唯一值需要在worker中把原始值重编码为1-255, 编码表变化时所有瓦片都要重新投影
        const needToggle =
            isUniqueNow && oldType === "unique-value"
                ? codeChange(oldData.codeMap, newData.codeMap)
                : isUniqueNow || oldType === "unique-value";
        if (needToggle) {
            await this.onToggleUnique(isUniqueNow, isUniqueNow ? newData.codeMap : null);
            if (this.destroyed) return;
        }
        if (this.data) this.data.texture.destroy();
        newData.enable = true;
        newData.src = mapping;
        this.data = newData;

        function codeChange(map1: Map<number, number>, map2: Map<number, number>) {
            if (map1.size !== map2.size) return true;
            for (const k of map1.keys()) {
                if (map1.get(k) !== map2.get(k)) return true;
            }
            return false;
        }
    }
}

/**
 * 时序栅格图层(Cesium 自定义 Primitive):
 * 数据源 -> 重投影切片 -> 线程内GPU重投影为瓦片纹理 -> LRU缓存/金字塔 -> 贴地绘制并实时色带映射
 */
export class TimeSeriesRasterLayer {
    readonly isTimeSeriesRasterLayer = true;
    show = true;
    opacity = 1;
    showDebugBorder = false; //显示瓦片边框
    debug = false; //收集重投影切片信息(供调试面板使用)
    verbose = false; //输出线程与缓存日志
    preload: PreloadOpts = {frame: 5};
    debugData: LayerDebugData | null = null;
    onDebugData: ((data: LayerDebugData | null) => void) | null = null;
    onError: ((message: string) => void) | null = null;
    onLoaded: (() => void) | null = null; //数据源切换完成
    readonly tileScheme: TileScheme;
    readonly colorMapping: ColorMappingHost;
    //矢量场箭头图片纹理
    arrowTexture: {src: string; texture: C.Texture; aspect: number} | null = null;

    private _source: TimeSeriesRasterSource | null = null;
    private _renderOpts: RasterRenderOpts | null = null;
    private _curTime = NaN;
    private instance: RasterRenderInstance | null = null;
    private instanceSeq = 0;
    private workerPool: RasterWorkerPool;
    private arrowSrc = "";
    private arrowSeq = 0;
    private destroyed = false;

    constructor(private viewer: C.Viewer, opts: TimeSeriesRasterLayerOptions = {}) {
        this.tileScheme = opts.tileScheme ?? createWebMercatorTileScheme();
        const cores = navigator.hardwareConcurrency || 4;
        this.workerPool = new RasterWorkerPool(opts.workerCount ?? Math.min(4, Math.max(1, cores - 2)));
        const context = viewer.scene.context;
        this.colorMapping = new ColorMappingHost(
            context,
            async (enable, codeMap) => {
                await this.instance?.toggleUniqueCodeMapping(enable, codeMap);
            },
            (error) => this.reportError(error)
        );
    }

    get source() {
        return this._source;
    }

    set source(source: TimeSeriesRasterSource | null) {
        this._source = source;
        void this.rebuild();
    }

    get renderOpts() {
        return this._renderOpts;
    }

    set renderOpts(opts: RasterRenderOpts | null) {
        this._renderOpts = opts;
    }

    get curTime() {
        return this._curTime;
    }

    set curTime(time: number) {
        // 外部赋值和自动播放沿用正常预取窗口。
        this.setCurrentTime(time);
    }

    /** 数据源重投影后的范围(Web墨卡托) */
    get fullExtent() {
        return this.instance?.fullExtent ?? null;
    }

    get ready() {
        return !!this.instance;
    }

    getLoadStat(time: number) {
        return this.instance?.getLoadStat(time) ?? 0;
    }

    //数据源整体范围对应的经纬度矩形
    getRectangle(): C.Rectangle | null {
        const extent = this.fullExtent;
        if (!extent) return null;
        return C.Rectangle.fromRadians(
            extent.xmin / WEB_MERCATOR_RADIUS,
            2 * Math.atan(Math.exp(extent.ymin / WEB_MERCATOR_RADIUS)) - Math.PI / 2,
            extent.xmax / WEB_MERCATOR_RADIUS,
            2 * Math.atan(Math.exp(extent.ymax / WEB_MERCATOR_RADIUS)) - Math.PI / 2
        );
    }

    private reportError(error: unknown) {
        if (this.destroyed) return;
        const message = error instanceof Error ? error.message : String(error);
        console.error("[TimeSeriesRasterLayer]", error);
        this.onError?.(message);
    }

    //切换数据源: 释放旧实例, 在线程内完成重投影切片后创建新的渲染实例
    private async rebuild() {
        const seq = ++this.instanceSeq;
        const source = this._source;
        this.debugData = null;
        this.onDebugData?.(null);
        this.instance?.destroy();
        this.instance = null;
        if (!source) return;
        let ports: MessagePort[] | null = null;
        let portsTaken = false;
        try {
            const checked = checkRasterSource(source);
            ports = await this.workerPool.createContexts();
            if (seq !== this.instanceSeq) return;
            const splitResult = await this.workerPool.split({
                col: checked.col,
                row: checked.row,
                srcExtent: checked.extent,
                srcCrs: checked.crs,
                dstCrs: "EPSG:3857",
                dstTileScheme: this.tileScheme,
                padding: 8,
                debug: this.debug,
            });
            if (seq !== this.instanceSeq) return;
            const instance = await RasterRenderInstance.create({
                layer: this,
                viewer: this.viewer,
                context: this.viewer.scene.context,
                source: checked,
                splitResult,
                ports,
                tileScheme: this.tileScheme,
            });
            portsTaken = true;
            if (seq !== this.instanceSeq || this.destroyed) {
                instance.destroy();
                return;
            }
            this.instance = instance;
            //色带宿主早于渲染实例建立时, 唯一值编码的切换通知不到新实例, 这里按宿主的当前状态补上
            const uniqueCode = this.colorMapping.getUniqueCode();
            if (uniqueCode) await instance.toggleUniqueCodeMapping(true, uniqueCode);
            if (seq !== this.instanceSeq || this.destroyed) return;
            if (this.debug) {
                this.debugData = {tileSplit: splitResult.tileSplit, projectData: splitResult.projectData};
                this.onDebugData?.(this.debugData);
            }
            this.onLoaded?.();
        } catch (error) {
            if (seq === this.instanceSeq) this.reportError(error);
        } finally {
            if (!portsTaken && ports) {
                ports.forEach((port) => {
                    port.postMessage({type: RequestRasterWorkerType.close});
                    port.close();
                });
            }
        }
    }

    //箭头图片变化时重新加载纹理
    private syncArrowImage(src: string | undefined) {
        if (!src) {
            this.arrowSrc = "";
            return;
        }
        if (src === this.arrowSrc) return;
        this.arrowSrc = src;
        const seq = ++this.arrowSeq;
        loadImage(src)
            .then((image) => {
                if (this.destroyed || seq !== this.arrowSeq) return;
                this.arrowTexture?.texture.destroy();
                this.arrowTexture = {
                    src,
                    texture: new C.Texture({
                        context: this.viewer.scene.context,
                        source: image,
                        flipY: true,
                        skipColorSpaceConversion: true,
                        sampler: new C.Sampler({
                            minificationFilter: C.TextureMinificationFilter.LINEAR,
                            magnificationFilter: C.TextureMagnificationFilter.LINEAR,
                            wrapS: C.TextureWrap.CLAMP_TO_EDGE,
                            wrapT: C.TextureWrap.CLAMP_TO_EDGE,
                        }),
                    }),
                    aspect: image.naturalWidth / image.naturalHeight || 1,
                };
            })
            .catch((error) => this.reportError(error));
    }

    update(frameState: C.FrameState) {
        if (this.destroyed) return;
        const opts = this._renderOpts;
        if (opts) {
            let mapping: ColorMapping | undefined = opts.colorMapping;
            //矢量场仅支持 gradient / class-break 类型的 colorMapping
            if (opts.type === "vector-field" && mapping?.type === "unique-value") mapping = undefined;
            this.colorMapping.sync(mapping);
            if (opts.type === "vector-field") this.syncArrowImage(opts.arrowImg);
        }
        this.instance?.update(frameState);
    }

    isDestroyed() {
        return this.destroyed;
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.instanceSeq++;
        this.arrowSeq++;
        this.instance?.destroy();
        this.instance = null;
        this.colorMapping.destroy();
        this.workerPool.destroy();
        this.arrowTexture?.texture.destroy();
        this.arrowTexture = null;
    }

    setCurrentTime(time: number, seek = false) {
        this._curTime = time;
        this.instance?.setTime(seek);
    }
}
