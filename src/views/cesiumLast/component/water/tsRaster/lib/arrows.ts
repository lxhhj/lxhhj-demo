import * as C from "cesium";
import {ARROW_FRAGMENT_SHADER, ARROW_VERTEX_SHADER} from "./shaders";

//每个箭头实例的浮点数个数: positionHigh(3) positionLow(3) dir(3) left(3) size(1) color(4)
export const ARROW_INSTANCE_STRIDE = 17;

export interface ArrowStyle {
    texture: C.Texture;
    aspect: number; //箭头图片宽高比
    useImageColor: boolean; //使用图片自身颜色
    gap: number;
    opacity: number;
    sizeRange: [number, number];
    valueRange: [number, number];
    colorFor: (value: number) => [number, number, number, number] | null;
}

//贴地的实例化箭头: 位置在椭球面, 方向沿当地切平面上的流速方向, 尺寸按各点的地面分辨率换算成世界尺寸
export class VectorFieldArrows {
    private cornerBuffer: C.Buffer;
    private indexBuffer: C.Buffer;
    private vertexArray: C.VertexArray | null = null;
    private instanceCount = 0;
    //上一帧已提交、可安全销毁的顶点数组
    private retired: C.VertexArray[] = [];
    private program: C.ShaderProgram;
    private renderState: C.RenderState;
    private command: C.DrawCommand;
    private style: ArrowStyle | null = null;
    private uniforms = {aspect: 1, useImageColor: 0, opacity: 1};
    private destroyed = false;

    constructor(private context: C.Context, owner: unknown) {
        this.cornerBuffer = C.Buffer.createVertexBuffer({
            context,
            typedArray: new Float32Array([0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1]),
            usage: C.BufferUsage.STATIC_DRAW,
        });
        this.indexBuffer = C.Buffer.createIndexBuffer({
            context,
            typedArray: new Uint16Array([0, 1, 2, 3, 4, 5]),
            usage: C.BufferUsage.STATIC_DRAW,
            indexDatatype: C.IndexDatatype.UNSIGNED_SHORT,
        });
        //两个缓冲被所有实例数组共享, 不能随某个顶点数组销毁
        this.cornerBuffer.vertexArrayDestroyable = false;
        this.indexBuffer.vertexArrayDestroyable = false;
        this.program = C.ShaderProgram.fromCache({
            context,
            vertexShaderSource: ARROW_VERTEX_SHADER,
            fragmentShaderSource: ARROW_FRAGMENT_SHADER,
            attributeLocations: {a_corner: 0, i_positionHigh: 1, i_positionLow: 2, i_dir: 3, i_left: 4, i_size: 5, i_color: 6},
        });
        this.renderState = C.RenderState.fromCache({
            depthTest: {enabled: true},
            depthMask: false,
            culling: {enabled: false},
            blending: C.BlendingState.ALPHA_BLEND,
        });
        this.command = new C.DrawCommand({
            owner,
            //叠加通道: 在全部半透明(含 OIT)之后绘制。viewer 默认开启 orderIndependentTranslucency,
            //同一深度的两层半透明会被 OIT 混合, 箭头无法靠排序叠在背景色斑之上
            pass: C.Pass.OVERLAY,
            primitiveType: C.PrimitiveType.TRIANGLES,
            vertexArray: undefined as unknown as C.VertexArray,
            count: 6,
            shaderProgram: this.program,
            renderState: this.renderState,
            boundingVolume: new C.BoundingSphere(new C.Cartesian3(), 1),
            uniformMap: {
                u_arrow: () => this.style?.texture,
                u_aspect: () => this.uniforms.aspect,
                u_useImageColor: () => this.uniforms.useImageColor,
                u_opacity: () => this.uniforms.opacity,
            },
        });
    }

    setStyle(style: ArrowStyle | null) {
        this.style = style;
        if (style) {
            this.uniforms.aspect = style.aspect || 1;
            this.uniforms.useImageColor = style.useImageColor ? 1 : 0;
            this.uniforms.opacity = style.opacity;
        }
    }

    //data 为按 ARROW_INSTANCE_STRIDE 排列的实例数据, 长度为0表示不显示
    setInstances(data: Float32Array) {
        if (this.vertexArray) this.retired.push(this.vertexArray);
        this.vertexArray = null;
        this.instanceCount = 0;
        if (!data.length) return;
        const instanceBuffer = C.Buffer.createVertexBuffer({
            context: this.context,
            typedArray: data,
            usage: C.BufferUsage.DYNAMIC_DRAW,
        });
        const stride = ARROW_INSTANCE_STRIDE * 4;
        const instanceAttribute = (index: number, components: number, offset: number) => ({
            index,
            vertexBuffer: instanceBuffer,
            componentsPerAttribute: components,
            componentDatatype: C.ComponentDatatype.FLOAT,
            offsetInBytes: offset * 4,
            strideInBytes: stride,
            instanceDivisor: 1,
        });
        this.vertexArray = new C.VertexArray({
            context: this.context,
            attributes: [
                {
                    index: 0,
                    vertexBuffer: this.cornerBuffer,
                    componentsPerAttribute: 2,
                    componentDatatype: C.ComponentDatatype.FLOAT,
                },
                instanceAttribute(1, 3, 0),
                instanceAttribute(2, 3, 3),
                instanceAttribute(3, 3, 6),
                instanceAttribute(4, 3, 9),
                instanceAttribute(5, 1, 12),
                instanceAttribute(6, 4, 13),
            ],
            indexBuffer: this.indexBuffer,
        });
        this.instanceCount = data.length / ARROW_INSTANCE_STRIDE;
    }

    //boundingVolume 为实例分布范围(世界坐标), 仅用于视锥剔除
    update(frameState: {commandList: C.DrawCommand[]}, boundingVolume: C.BoundingSphere) {
        this.retired.forEach((vertexArray) => vertexArray.destroy());
        this.retired.length = 0;
        if (!this.vertexArray || !this.style) return;
        this.command.boundingVolume = boundingVolume;
        this.command.vertexArray = this.vertexArray;
        this.command.instanceCount = this.instanceCount;
        frameState.commandList.push(this.command);
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.retired.forEach((vertexArray) => vertexArray.destroy());
        this.vertexArray?.destroy();
        this.cornerBuffer.destroy();
        this.indexBuffer.destroy();
        this.program.destroy();
        this.style = null;
    }
}
