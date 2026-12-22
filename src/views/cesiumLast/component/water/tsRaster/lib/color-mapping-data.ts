import * as C from "cesium";
import {
    ClassBreakColorMapping,
    ColorMapping,
    createClassBreakColorMappingBuffer,
    createGradientColorMappingFromStops,
    createUniqueValueColorMappingBuffer,
    formatClassBreaks,
    GradientColorMapping,
    parseColor,
    UniqueValueColorMapping,
} from "./color-mapping";
import {
    ClassBreakColorMappingData,
    ColorMappingData,
    GradientColorMappingData,
} from "./common";
import {loadImage} from "./misc";

const LUT_SIZE = 256;

const nearestSampler = () =>
    new C.Sampler({
        minificationFilter: C.TextureMinificationFilter.NEAREST,
        magnificationFilter: C.TextureMagnificationFilter.NEAREST,
        wrapS: C.TextureWrap.CLAMP_TO_EDGE,
        wrapT: C.TextureWrap.CLAMP_TO_EDGE,
    });

const linearSampler = () =>
    new C.Sampler({
        minificationFilter: C.TextureMinificationFilter.LINEAR,
        magnificationFilter: C.TextureMagnificationFilter.LINEAR,
        wrapS: C.TextureWrap.CLAMP_TO_EDGE,
        wrapT: C.TextureWrap.CLAMP_TO_EDGE,
    });

export type Rgba = [number, number, number, number];

//把一条横向色带图读取为 LUT_SIZE 个RGBA查色值(与着色器 texture(map, vec2(x, 0.5)) 的采样位置一致)
function lutFromCanvas(canvas: HTMLCanvasElement) {
    const ctx = canvas.getContext("2d", {willReadFrequently: true})!;
    const lut = new Uint8ClampedArray(LUT_SIZE * 4);
    for (let i = 0; i < LUT_SIZE; i++) {
        const x = Math.min(canvas.width - 1, Math.floor(((i + 0.5) / LUT_SIZE) * canvas.width));
        const d = ctx.getImageData(x, Math.floor(canvas.height / 2), 1, 1).data;
        lut[i * 4] = d[0];
        lut[i * 4 + 1] = d[1];
        lut[i * 4 + 2] = d[2];
        lut[i * 4 + 3] = d[3];
    }
    return lut;
}

//构建colorMapping纹理, 同时生成cpu端查色数据(供箭头逐实例着色)
export async function buildColorMappingData(context: C.Context, colorMapping: ColorMapping): Promise<ColorMappingData> {
    const type = colorMapping.type;
    if (type === "gradient") {
        const mapping = colorMapping.stops;
        const trunc = [colorMapping.truncHead ?? false, colorMapping.truncTail ?? false];
        let canvas: HTMLCanvasElement;
        if (typeof mapping === "string") {
            //自定义图片
            const image = await loadImage(mapping);
            canvas = document.createElement("canvas");
            canvas.width = image.naturalWidth || image.width;
            canvas.height = image.naturalHeight || image.height;
            canvas.getContext("2d")!.drawImage(image, 0, 0);
        } else {
            //颜色数组 / addColorStop 参数, 画成色带
            canvas = createGradientColorMappingFromStops(mapping, LUT_SIZE, 1, "canvas");
        }
        const texture = new C.Texture({
            context,
            source: canvas,
            flipY: false,
            skipColorSpaceConversion: true,
            sampler: linearSampler(),
        });
        return {
            type,
            texture,
            lut: lutFromCanvas(canvas),
            valueRange: colorMapping.valueRange,
            trunc,
        };
    } else if (type === "class-break") {
        const buffer = createClassBreakColorMappingBuffer(colorMapping.breaks);
        const breaks = formatClassBreaks(colorMapping.breaks) as {min: number; max: number; color: string}[];
        const colors = breaks.map((item) => {
            const {r, g, b, a} = parseColor(item.color);
            return [r, g, b, a * 255] as Rgba;
        });
        const tex = new C.Texture({
            context,
            width: buffer.width,
            height: buffer.height,
            pixelFormat: C.PixelFormat.RGBA,
            pixelDatatype: C.PixelDatatype.FLOAT,
            source: {width: buffer.width, height: buffer.height, arrayBufferView: buffer.data},
            sampler: nearestSampler(),
        });
        return {
            type,
            texture: tex,
            lut: new Uint8ClampedArray(colors.flat()),
            breaks: buffer.width,
            trunc: [colorMapping.truncHead ?? false, colorMapping.truncTail ?? false],
            min: buffer.min,
            max: buffer.max,
            entries: breaks.map(({min, max}) => ({min, max})),
        };
    } else {
        const mappings = colorMapping.mapping;
        const count = mappings.length;
        if (count > 255) throw new Error("唯一值编码最多支持255个唯一值");
        //重新编码, 编码从1开始, 0暂时保留
        const codeMap = new Map<number /*原始值*/, number /*新的编码值*/>();
        const mappingArr = [] as { color: string; enable: boolean }[];
        let hasShow = false;
        for (let index = 0; index < count; index++) {
            const item = mappings[index];
            const oldCode = item.value;
            if (Math.floor(oldCode) !== oldCode) throw new Error("编码值必须是整数");
            const newCode = index + 1; //1-255,
            codeMap.set(oldCode, newCode);
            const show = item.enable ?? true;
            hasShow = hasShow || show;
            mappingArr.push({
                color: item.color,
                enable: show,
            });
        }
        const buffer = createUniqueValueColorMappingBuffer(mappingArr);
        const tex = new C.Texture({
            context,
            width: buffer.width,
            height: buffer.height,
            pixelFormat: C.PixelFormat.RGBA,
            pixelDatatype: C.PixelDatatype.UNSIGNED_BYTE,
            source: {width: buffer.width, height: buffer.height, arrayBufferView: buffer.data},
            sampler: nearestSampler(),
        });
        return {
            type,
            texture: tex,
            codeMap,
            hasShowCode: hasShow,
        };
    }
}

//cpu端着色, 与着色器中的 mappingcolor_* 语义一致, 返回null表示透明(截断)
export function createCpuColorLookup(
    data: GradientColorMappingData | ClassBreakColorMappingData,
    fallbackValueRange?: number[]
): (value: number) => Rgba | null {
    const [truncHead, truncTail] = data.trunc;
    if (data.type === "gradient") {
        const range = data.valueRange || fallbackValueRange;
        if (!range) return () => null;
        const [min, max] = range;
        return (value) => {
            if ((value <= min && truncHead) || (value > max && truncTail)) return null;
            const x = max === min ? 1 : Math.min(1, Math.max(0, (value - min) / (max - min)));
            const i = Math.min(LUT_SIZE - 1, Math.floor(x * LUT_SIZE)) * 4;
            return [data.lut[i], data.lut[i + 1], data.lut[i + 2], data.lut[i + 3] / 255];
        };
    }
    const count = data.breaks;
    const colorAt = (i: number): Rgba => {
        const o = i * 4;
        return [data.lut[o], data.lut[o + 1], data.lut[o + 2], data.lut[o + 3] / 255];
    };
    return (value) => {
        for (let i = 0; i < count; i++) {
            if (i === 0 && value <= data.entries[0].min) return truncHead ? null : colorAt(0);
            if (value <= data.entries[i].max) return colorAt(i);
        }
        return truncTail ? null : colorAt(count - 1);
    };
}
