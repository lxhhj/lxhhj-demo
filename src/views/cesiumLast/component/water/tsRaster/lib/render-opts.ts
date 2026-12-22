import type {ClassBreakColorMapping, ColorMapping, GradientColorMapping, UniqueValueColorMapping} from "./color-mapping";
import type {PartialOptional} from "./global";

export type AnyColorMapping = ColorMapping;

//简单值渲染配置(色带映射在片元着色器中实时完成, 切换色带无需重新投影瓦片)
export interface RasterSimpleRenderOpts {
    type: "simple";
    renderSampling: "nearest" | "linear"; //渲染采样方式
    colorMapping: AnyColorMapping;
}

//箭头大小: number=固定像素; [min,max]=按值域线性映射(值域取renderOpts.valueRange); 对象可单独指定值域
export type VectorArrowSize = number | number[] | { valueRange?: number[]; sizeRange: number[] };

export interface VectorFieldRenderOpts {
    type: "vector-field";
    valueRange?: number[]; //用于映射的矢量模的值域, 各类mapping.valueRange未指定时的回退值
    colorMapping: PartialOptional<GradientColorMapping, "valueRange"> | ClassBreakColorMapping; //颜色映射
    background: boolean; //是否显示背景, colorMapping存在时候才生效
    backgroundAlpha: number; //背景的透明度
    arrowImg: string; //箭头图片, alpha通道用于颜色映射
    showArrow: boolean; //是否显示箭头
    gap: number; //箭头间隔(屏幕像素)
    enableArrowColorMapping: boolean; //是否启用颜色映射
    arrowDefaultColor?: string | null; //箭头默认颜色, enableArrowColorMapping = false 时生效, 如果未指定, 使用 arrowImg 图片自身颜色
    arrowSize: VectorArrowSize; //箭头大小(像素), 最低10
}

export type RasterRenderOpts = RasterSimpleRenderOpts | VectorFieldRenderOpts;

export function createSimpleRenderOpts(props: Partial<Omit<RasterSimpleRenderOpts, "type">> = {}): RasterSimpleRenderOpts {
    return {
        type: "simple",
        renderSampling: "linear",
        colorMapping: undefined,
        ...props,
    };
}

export function createVectorFieldRenderOpts(
    props: Partial<Omit<VectorFieldRenderOpts, "type">> = {}
): VectorFieldRenderOpts {
    return {
        type: "vector-field",
        colorMapping: undefined,
        background: false,
        backgroundAlpha: 1,
        arrowImg: undefined,
        showArrow: true,
        gap: 40,
        enableArrowColorMapping: true,
        arrowDefaultColor: undefined,
        arrowSize: [20, 40],
        ...props,
    };
}
