import {TransferResult} from "./global";
import {RasterProjectSplitParams, getRasterProjectionExtentTileSplit} from "./reproject-split";
import {bilinearSample, extractSubRegion, extractVectorFieldSubRegion} from "./misc";
import {LRUCache} from "./LRU";
import {RasterTimeData, TaskId, TimeSeriesRasterSourceType} from "./types";
import {findCoverTileBoundsAtGivenLevel} from "./tile";
import {isNil} from "lodash-es";
import {isAbortError} from "./common";
import {getRasterProjectContext} from "./project";
import {createProjector, Extent} from "./crs";
import {
    RasterCtxInitParams,
    RasterPortMessage,
    RasterTileSplitResult,
    RequestRasterWorkerType,
    Res_FrameTimeData,
    ResponseRasterWorkerType,
    TileSplitItem,
} from "./raster-messages";

//保持线程侧端口存活
const __STORE__ = new Map<number, MessagePort>();

//重投影切片, 在worker内执行避免阻塞主线程
export async function rasterReprojectExtentSplit(opts: RasterProjectSplitParams): Promise<{
    fullExtent: Extent;
    tileSplit: TileSplitItem[];
    projectData: RasterTileSplitResult["projectData"];
    level: number;
    bounds: number[];
}> {
    const {tileSplit, fullExtent, projectData} = await getRasterProjectionExtentTileSplit(opts);
    if (!tileSplit.length) throw new Error("栅格范围投影后没有覆盖任何瓦片, 请检查source.extent与source.crs");
    const level = tileSplit[0].tileInfo.z;
    const bounds = findCoverTileBoundsAtGivenLevel(fullExtent, opts.dstTileScheme, level);
    return {
        fullExtent,
        tileSplit: tileSplit.map((i) => {
            return {
                id: i.tileInfo.id,
                debugData: i.debugData,
                imageExtent: i.imageExtent,
                positionRTC: i.positionRTC,
                uv: i.uv,
            };
        }),
        projectData,
        level,
        bounds,
    };
}

//创建一个重投影上下文, 返回与主线程通信的端口
export async function createRasterReprojectContext() {
    const storeId = newReprojectCtxId();
    const result = await _create(storeId);
    return {
        result,
        transferList: [result.port],
    } as TransferResult<typeof result>;
}

const newReprojectCtxId = (() => {
    let id = 0;
    return () => ++id;
})();

type TaskItem = {
    kind: "tile" | "sample";
    tileId: string | null;
    time: number;
    points?: Float64Array;
};

async function _create(storeId: number) {
    const newRequestTaskId = (() => {
        let id = 0;
        return () => ++id;
    })();
    let $enableUniqueMapping = false;
    let $uniqueCodeMap: Map<number /*原始值*/, number /*映射值*/>;
    let $meta: {
        noDataValue: number;
        col: number;
        row: number;
        outputSize: number[];
        type: TimeSeriesRasterSourceType;
        srcExtent: Extent;
        cellWidth: number;
        cellHeight: number;
    };
    let $srcInverter: ((pointDst: number[]) => number[]) | null = null;
    const {markEmpty, isEmpty} = (() => {
        const set = new Set<string /* tileId + time */>(); //为空的切片集合(值全为noDataValue)
        return {
            markEmpty(tileId: string, time: number) {
                set.add([tileId, time].join(":"));
            },
            isEmpty(tileId: string, time: number) {
                return set.has([tileId, time].join(":"));
            },
        };
    })();
    const $splitTileMap = new Map<string /*tileId */,
        {
            subImageRange: { sx: number; sy: number; width: number; height: number };
            triangleCount: number; //三角形数量
            glResource: {
                positionRTC: WebGLBuffer;
                uv: WebGLBuffer;
            };
            //顶点坐标和uv
            resource: {
                positionRTC: number[][];
                uv: number[][];
            };
        }>();

    const $frameManager = (() => {
        const taskMap = new Map<TaskId,
            {
                taskId: TaskId;
                time: number;
                status: "success" | "pending" | "error";
                error: any;
            }>();
        const getTaskAtTime = (time: number) => {
            return Array.from(taskMap.entries()).find((i) => i[1].time === time)?.[1];
        };
        const cache = new LRUCache<RasterTimeData, number /*time*/>(5, {
            onRemove(obj, time) {
                const record = getTaskAtTime(time);
                record && taskMap.delete(record.taskId);
            },
        });
        const runningTaskIds = new Set<TaskId>();
        return {
            getTaskAtTime,
            taskMap,
            runningTaskIds,
            cache,
            cancelFrameAtTimes: (times: Set<number>) => {
                const deletes = [] as number[];
                Array.from(taskMap.entries()).forEach(([taskId, record]) => {
                    if (record.status === "pending" && times.has(record.time)) {
                        taskMap.delete(taskId);
                        runningTaskIds.delete(taskId);
                        cache.remove(record.time);
                        deletes.push(record.time);
                    }
                });
                setTimeout(walkTaskQueue);
            },
            fetchFrame: (time: number) => {
                if (runningTaskIds.size >= 2) return; //最多同时2个任务
                let taskRecord = getTaskAtTime(time);
                if (!taskRecord) {
                    const taskId = [time, newRequestTaskId()].join("/");
                    taskRecord = {
                        taskId,
                        time,
                        status: "pending",
                        error: null,
                    };
                    taskMap.set(taskId, taskRecord);
                    runningTaskIds.add(taskId);
                    sendMessage({
                        type: RequestRasterWorkerType.getFrameDataAtTime,
                        data: time,
                        taskId,
                    });
                }
            },
            resolveFetch: (data: Res_FrameTimeData) => {
                const {taskId, status, data: frameResult, errMsg} = data;
                const item = taskMap.get(taskId);
                if (!item) return;
                if (status === "success") {
                    const {noDataValue} = $meta;
                    //对vectorField做转换
                    if ($meta.type === "vector-field" && !isNil(noDataValue)) {
                        const arr = frameResult.data as number[];
                        for (let i = arr.length; i--;) {
                            if (arr[i] === noDataValue) arr[i] = 0;
                        }
                    }
                    cache.add(item.time, frameResult.data);
                    item.status = "success";
                } else {
                    if (isAbortError(errMsg)) {
                        taskMap.delete(taskId);
                    } else {
                        item.status = "error";
                        item.error = errMsg;
                    }
                }
                runningTaskIds.delete(taskId);
                setTimeout(walkTaskQueue);
            },
            isFetchError: (time: number) => {
                return getTaskAtTime(time)?.error;
            },
            getFrameData: (time: number) => cache.get(time),
            destroy: () => {
                cache.clear();
                taskMap.clear();
            },
        };
    })();

    //任务队列
    const $tileTimeDataTaskQueue = new Map<TaskId /*taskId*/, TaskItem>();
    const channel = new MessageChannel();
    const myPort = channel.port1;

    const sendMessage = (msg: RasterPortMessage, transfer?: Transferable[]) => {
        myPort.postMessage(msg, transfer);
    };
    myPort.onmessage = async (e: MessageEvent<RasterPortMessage>) => {
        const msgData = e.data;
        const type = msgData.type;
        if (type === RequestRasterWorkerType.init) {
            init(msgData.data);
            sendMessage({
                type: ResponseRasterWorkerType.init,
                data: null,
                status: "success",
                taskId: msgData.taskId,
            });
        } else if (type === RequestRasterWorkerType.cancelGetTileDataAtTimeBatch) {
            $tileTimeDataTaskQueue.size &&
                msgData.data.forEach((taskId) => {
                    const item = $tileTimeDataTaskQueue.get(taskId);
                    if (!item) return;
                    $tileTimeDataTaskQueue.delete(taskId);
                });
        } else if (type === RequestRasterWorkerType.cancelFrameAndTaskAtTimes) {
            const timeSet = new Set(msgData.data);
            $frameManager.cancelFrameAtTimes(timeSet);
            Array.from($tileTimeDataTaskQueue.keys()).forEach((taskId) => {
                const item = $tileTimeDataTaskQueue.get(taskId);
                if (timeSet.has(item.time)) {
                    $tileTimeDataTaskQueue.delete(taskId);
                }
            });
        }
        //获取某个时间某个tile
        else if (type === RequestRasterWorkerType.getTileDataAtTimeBatch) {
            msgData.data.forEach(({taskId, tileId, time}) => {
                if (!$splitTileMap.has(tileId) || isEmpty(tileId, time)) {
                    sendMessage({
                        type: ResponseRasterWorkerType.getTileDataAtTime,
                        data: {
                            type: $meta.type,
                            imagebitmap: null,
                            range: null,
                            costTime: null,
                            time,
                            tileId,
                        },
                        taskId,
                        status: "success",
                    });
                    return;
                }
                if ($tileTimeDataTaskQueue.has(taskId)) {
                    return;
                }
                $tileTimeDataTaskQueue.set(taskId, {kind: "tile", tileId, time});
                $frameManager.fetchFrame(time);
            });
            walkTaskQueue();
        }
        //采样矢量场
        else if (type === RequestRasterWorkerType.sampleVectorField) {
            const {taskId, points, time} = msgData.data;
            if ($tileTimeDataTaskQueue.has(taskId)) return;
            $tileTimeDataTaskQueue.set(taskId, {kind: "sample", tileId: null, time, points});
            $frameManager.fetchFrame(time);
            walkTaskQueue();
        }
        //销毁
        else if (type === RequestRasterWorkerType.close) {
            $tileTimeDataTaskQueue.clear();
            const glObjects = Array.from($splitTileMap.values())
                .map((i) => [i.glResource?.positionRTC, i.glResource?.uv])
                .flat()
                .filter(Boolean);
            if (glObjects.length) {
                getRasterProjectContext().disposeItems(glObjects as WebGLBuffer[]);
            }
            $splitTileMap.clear();
            $frameManager.destroy();
            myPort.close();
            __STORE__.delete(storeId);
        }
        //切换编码转换
        else if (type === RequestRasterWorkerType.toggleUniqueCodeMapping) {
            const {enable, codeMap} = msgData.data;
            if ($enableUniqueMapping !== enable) {
                $tileTimeDataTaskQueue.clear(); //清空待做任务
                $enableUniqueMapping = enable;
                $uniqueCodeMap = codeMap;
                if (enable) {
                    codeMap.set($meta.noDataValue, $meta.noDataValue);
                }
            }
            sendMessage({
                type: ResponseRasterWorkerType.toggleUniqueCodeMapping,
                data: undefined,
                taskId: msgData.taskId,
                status: "success",
            });
        }
        //获取某个时间的帧数据的返回结果
        else if (type === ResponseRasterWorkerType.getFrameDataAtTime) {
            //获取帧数据的返回结果
            $frameManager.resolveFetch(msgData as Res_FrameTimeData);
        }
    };

    function walkTaskQueue() {
        if (!$tileTimeDataTaskQueue.size) return;
        let hasFrameDataSettled = false;
        for (let taskId of $tileTimeDataTaskQueue.keys()) {
            const item = $tileTimeDataTaskQueue.get(taskId);
            const error = $frameManager.isFetchError(item.time);
            if (error) {
                sendMessage({
                    type:
                        item.kind === "sample"
                            ? ResponseRasterWorkerType.sampleVectorField
                            : ResponseRasterWorkerType.getTileDataAtTime,
                    taskId,
                    status: "error",
                    data: undefined,
                    errMsg: error,
                });
                $tileTimeDataTaskQueue.delete(taskId);
                hasFrameDataSettled = true;
                continue;
            }
            const frameData = $frameManager.getFrameData(item.time);
            if (!frameData) {
                $frameManager.fetchFrame(item.time);
                continue;
            }
            hasFrameDataSettled = true;
            try {
                if (item.kind === "sample") {
                    const result = sampleVectorField(frameData, item.points);
                    sendMessage(
                        {
                            type: ResponseRasterWorkerType.sampleVectorField,
                            data: result,
                            taskId,
                            status: "success",
                        },
                        [result.buffer]
                    );
                } else {
                    const result = run(frameData, item.tileId, item.time);
                    if (!result) markEmpty(item.tileId, item.time);
                    sendMessage(
                        {
                            type: ResponseRasterWorkerType.getTileDataAtTime,
                            data: {
                                ...result,
                                tileId: item.tileId,
                                time: item.time,
                            },
                            taskId,
                            status: "success",
                        },
                        result ? [result.imagebitmap] : undefined
                    );
                    //每投影一块瓦片就让出一次线程, 以及时响应取消等消息
                    break;
                }
            } catch (e) {
                sendMessage({
                    type:
                        item.kind === "sample"
                            ? ResponseRasterWorkerType.sampleVectorField
                            : ResponseRasterWorkerType.getTileDataAtTime,
                    taskId,
                    status: "error",
                    data: undefined,
                    errMsg: e instanceof Error ? e.message : e,
                });
            } finally {
                $tileTimeDataTaskQueue.delete(taskId);
            }
        }

        hasFrameDataSettled && setTimeout(walkTaskQueue);

        function run(frameData: RasterTimeData, tileId: string, time: number) {
            const now = performance.now();
            const {projectSingleChannel, disposeItems, createBuffer, projectVectorField} = getRasterProjectContext();
            const tileCtx = $splitTileMap.get(tileId);
            if (!tileCtx.glResource) {
                tileCtx.glResource = {
                    positionRTC: createBuffer(new Float32Array(tileCtx.resource.positionRTC.flat(2) as number[])),
                    uv: createBuffer(new Float32Array(tileCtx.resource.uv.flat(2) as number[])),
                };
                tileCtx.resource = null; //上传gpu后释放内存
            }
            if ($meta.type === "vector-field") {
                const subImage = extractVectorFieldSubRegion(
                    frameData as number[],
                    [$meta.col, $meta.row],
                    tileCtx.subImageRange,
                    Float32Array
                );
                if (!subImage) {
                    markEmpty(tileId, time);
                    return null;
                }
                const range = [subImage.umin, subImage.umax, subImage.vmin, subImage.vmax];
                const result = projectVectorField({
                    outputTexSize: $meta.outputSize,
                    inputDataTex: subImage.pixel,
                    inputDataTexSize: [tileCtx.subImageRange.width, tileCtx.subImageRange.height],
                    positionRTC: tileCtx.glResource.positionRTC,
                    uv: tileCtx.glResource.uv,
                    valueRange: range,
                    triangles: tileCtx.triangleCount,
                    sampling: "nearest",
                });
                disposeItems([result.tex]);
                return {
                    type: $meta.type,
                    imagebitmap: result.imagebitmap,
                    range,
                    costTime: performance.now() - now,
                };
            } else {
                const subImage = extractSubRegion(
                    frameData as number[],
                    [$meta.col, $meta.row],
                    tileCtx.subImageRange,
                    $meta.noDataValue,
                    Float32Array
                );
                if (!subImage) {
                    markEmpty(tileId, time);
                    return null;
                }
                if ($enableUniqueMapping) {
                    const arr = subImage.pixel;
                    for (let i = arr.length; i--;) {
                        arr[i] = $uniqueCodeMap.get(arr[i]);
                    }
                    subImage.min = 1;
                    subImage.max = $uniqueCodeMap.size - 1;
                }
                const result = projectSingleChannel({
                    outputTexSize: $meta.outputSize,
                    noDataValue: $meta.noDataValue,
                    inputDataTex: subImage.pixel,
                    inputDataTexSize: [tileCtx.subImageRange.width, tileCtx.subImageRange.height],
                    positionRTC: tileCtx.glResource.positionRTC,
                    uv: tileCtx.glResource.uv,
                    valueRange: [subImage.min, subImage.max],
                    triangles: tileCtx.triangleCount,
                    sampling: $enableUniqueMapping ? "nearest" : "linear",
                });
                disposeItems([result.tex]);
                return {
                    type: $meta.type,
                    imagebitmap: result.imagebitmap,
                    range: [subImage.min, subImage.max],
                    costTime: performance.now() - now,
                };
            }
        }
    }

    function init(opts: RasterCtxInitParams) {
        $meta = {
            noDataValue: opts.noDataValue,
            col: opts.col,
            row: opts.row,
            outputSize: [opts.outputSize, opts.outputSize],
            type: opts.type,
            srcExtent: opts.srcExtent,
            cellWidth: (opts.srcExtent.xmax - opts.srcExtent.xmin) / opts.col,
            cellHeight: (opts.srcExtent.ymax - opts.srcExtent.ymin) / opts.row,
        };
        //墨卡托 => 源坐标: 取"源坐标 => 墨卡托"投影的逆
        $srcInverter = opts.type === "vector-field" ? createProjector(opts.srcCrs, "EPSG:3857").invert : null;
        opts.tiles.forEach((item) => {
            const {id, positionRTC, uv, imageExtent} = item;
            $splitTileMap.set(id, {
                subImageRange: imageExtent,
                triangleCount: positionRTC.length / 3,
                glResource: null,
                resource: {positionRTC, uv},
            });
        });
    }

    //在目标(Web墨卡托)坐标处对矢量场做双线性采样, 输出 [u0,v0,u1,v1,...], 越界为NaN
    function sampleVectorField(frameData: RasterTimeData, points: Float64Array) {
        const out = new Float32Array(points.length);
        const {col, row, srcExtent, cellWidth, cellHeight} = $meta;
        const scratch = [0, 0];
        for (let i = 0; i < points.length; i += 2) {
            const [sx, sy] = $srcInverter([points[i], points[i + 1]]);
            if (!Number.isFinite(sx) || !Number.isFinite(sy)) {
                out[i] = out[i + 1] = NaN;
                continue;
            }
            //像元(i,j)中心位于 (i+0.5, j+0.5), 行号自上而下
            const fx = (sx - srcExtent.xmin) / cellWidth - 0.5;
            const fy = (srcExtent.ymax - sy) / cellHeight - 0.5;
            bilinearSample(frameData, col, row, fx, fy, 2, scratch);
            out[i] = scratch[0];
            out[i + 1] = scratch[1];
        }
        return out;
    }

    __STORE__.set(storeId, myPort);
    return {
        port: channel.port2,
    };
}
