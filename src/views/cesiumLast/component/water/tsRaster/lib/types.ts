import type {Texture} from "cesium";
import type {EnumTaskStatus} from "./common";
import type {CRSProperties, Extent} from "./crs";
import type {VTileNode} from "./tile";

export type RasterTimeData = ArrayLike<number>;

export type TimeSeriesRasterSourceType =
    | "simple" //简单值(默认) 单通道, 例如灰度图
    | "vector-field"; //矢量场, 2个分量, 例如流场图;

export type TimeSeriesRasterSource = {
    type: TimeSeriesRasterSourceType;
    times: number[]; //时间序列
    dataGetter: RasterTimeDataGetter; //获取时间数据
    col: number; //多少列
    row: number; //多少行
    extent: Extent; //栅格范围
    crs: CRSProperties; //坐标系
    noDataValue: number; //无效值
};

export type RasterTimeDataGetter = (time: number, index: number) => Promise<RasterTimeData>;

//瓦片投影后的数据
export type RasterTileProjectedData = {
    type: TimeSeriesRasterSourceType;
    imagebitmap: ImageBitmap | null;
    range: number[] | null; //值域范围
    time: number; //时间
    tileId: string; //瓦片id
    costTime: number; //花费时间
    worker?: {
        //debug信息,
        id: number; //线程id
        taskId: TaskId; //任务编号
    };
};

//瓦片渲染数据
export type RasterTileRenderResource = {
    range: number[];
    imagebitmap: ImageBitmap;
    tex: Texture;
};

//参与渲染的瓦片
export type RenderTile = {
    vTileNode: VTileNode;
    data1: RasterTileRenderResource | null;
    data2: RasterTileRenderResource | null;
    key1: string;
    key2: string;
    id: string;
};

export type RasterRenderResources = {
    renderTiles: RenderTile[];
    percent: number;
};

//瓦片任务记录
export type RasterTileRecord = {
    key: string;
    time: number;
    tileId: string;
    isEmpty: boolean | null;
    status: EnumTaskStatus;
};

export type TaskId = number | string;
