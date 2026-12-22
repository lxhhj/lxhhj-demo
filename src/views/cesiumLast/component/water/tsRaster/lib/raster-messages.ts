import type {Extent} from "./crs";
import type {ArrugatorOutput} from "./reproject-split";
import type {RasterTimeData, TaskId, TimeSeriesRasterSourceType} from "./types";

//主线程与栅格线程之间(经 MessagePort)传递的消息定义, 两侧共用, 不含运行时代码以外的依赖

export enum RequestRasterWorkerType {
    init = "init",
    getTileDataAtTime = "getTileDataAtTime",
    getTileDataAtTimeBatch = "getTileDataAtTimeBatch",
    cancelGetTileDataAtTimeBatch = "cancelGetTileDataAtTimeBatch",
    cancelFrameAndTaskAtTimes = "cancelFrameAndTaskAtTimes", //取消在time时刻的帧和对应任务
    getFrameDataAtTime = "getFrameDataAtTime",
    sampleVectorField = "sampleVectorField", //在给定目标坐标处采样矢量场
    close = "close",
    toggleUniqueCodeMapping = "toggleUniqueCodeMapping",
}

//初始化
export type Req_Init = {
    type: RequestRasterWorkerType.init;
    data: RasterCtxInitParams;
    taskId: TaskId;
};
//请求获取帧数据
export type Req_GetFrameTimeData = {
    type: RequestRasterWorkerType.getFrameDataAtTime;
    data: number;
    taskId: TaskId;
};
//请求获取tile在某个时间
export type Req_GetTileDataAtTimeBatch = {
    type: RequestRasterWorkerType.getTileDataAtTimeBatch;
    data: { tileId: string; time: number; taskId: TaskId }[];
};
//取消任务
export type Req_CancelTaskBatch = {
    type: RequestRasterWorkerType.cancelGetTileDataAtTimeBatch;
    data: TaskId[];
};
export type Req_CancelFrameAndTaskAtTimes = {
    type: RequestRasterWorkerType.cancelFrameAndTaskAtTimes;
    data: number[]; //times
};

//销毁
export type Req_Dispose = { type: RequestRasterWorkerType.close };
//切换编码
export type Req_ToggleColorMapping = {
    type: RequestRasterWorkerType.toggleUniqueCodeMapping;
    data: {
        enable: boolean;
        codeMap: Map<number, number>;
    };
    taskId: TaskId;
};
//采样矢量场, points 为目标(Web墨卡托)坐标 [x0,y0,x1,y1,...]
export type Req_SampleVectorField = {
    type: RequestRasterWorkerType.sampleVectorField;
    data: { taskId: TaskId; points: Float64Array; time: number };
};

export type RasterRequestMessage =
    | Req_Init
    | Req_CancelFrameAndTaskAtTimes
    | Req_CancelTaskBatch
    | Req_GetFrameTimeData
    | Req_GetTileDataAtTimeBatch
    | Req_SampleVectorField
    | Req_Dispose
    | Req_ToggleColorMapping;

/** response **/
export interface ResponseMessageBase<T> {
    taskId: TaskId;
    data: T;
    status: "success" | "error";
    errMsg?: any;
}
export const ResponseTypePrefix = "return:";

export enum ResponseRasterWorkerType {
    init = ResponseTypePrefix + RequestRasterWorkerType.init,
    getTileDataAtTime = ResponseTypePrefix + RequestRasterWorkerType.getTileDataAtTime,
    getFrameDataAtTime = ResponseTypePrefix + RequestRasterWorkerType.getFrameDataAtTime,
    sampleVectorField = ResponseTypePrefix + RequestRasterWorkerType.sampleVectorField,
    toggleUniqueCodeMapping = ResponseTypePrefix + RequestRasterWorkerType.toggleUniqueCodeMapping,
}

export type Res_Init = ResponseMessageBase<void> & {
    type: ResponseRasterWorkerType.init;
};
export type Res_FrameTimeData = ResponseMessageBase<{
    time: number;
    data: RasterTimeData;
}> & { type: ResponseRasterWorkerType.getFrameDataAtTime };

export type Res_TileDataAtTime = ResponseMessageBase<{
    type: TimeSeriesRasterSourceType;
    tileId: string;
    time: number;
    imagebitmap: ImageBitmap | null;
    range: number[] | null;
    costTime: number | null;
}> & { type: ResponseRasterWorkerType.getTileDataAtTime };

export type Res_SampleVectorField = ResponseMessageBase<Float32Array> & {
    type: ResponseRasterWorkerType.sampleVectorField;
};

export type Res_ToggleColorMapping = ResponseMessageBase<void> & {
    type: ResponseRasterWorkerType.toggleUniqueCodeMapping;
};

export type RasterResponseMessage =
    | Res_Init
    | Res_FrameTimeData
    | Res_TileDataAtTime
    | Res_SampleVectorField
    | Res_ToggleColorMapping;

export type RasterPortMessage = RasterRequestMessage | RasterResponseMessage;

export type TileSplitDebugData = {
    raw: number[][][];
    optimize: number[][][];
};

export type TileSplitItem = {
    id: string;
    debugData?: TileSplitDebugData;
    imageExtent: { sx: number; sy: number; width: number; height: number };
    positionRTC: number[][];
    uv: number[][];
};

export type RasterTileSplitResult = {
    fullExtent: Extent; //划分后dst范围
    tileSplit: TileSplitItem[];
    projectData: ArrugatorOutput | null;
    level: number; //重投影的level
    bounds: number[]; //baselevel tile边界[colmin, colmax, rowmin, rowmax]
};

export type RasterCtxInitParams = {
    tiles: TileSplitItem[];
    noDataValue: number;
    col: number;
    row: number;
    outputSize: number;
    type: TimeSeriesRasterSourceType;
    srcExtent: Extent;
    srcCrs: string;
};
