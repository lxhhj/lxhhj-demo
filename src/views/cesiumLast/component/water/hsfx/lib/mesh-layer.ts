import * as Cesium from 'cesium';
import type {FloodData} from './data-source';

export const colors = ['#b3ccff', '#8099ff', '#5980ff', '#2673f2', '#004dcc'];
export const levelColors = ['#66e6ff', '#00b3ff', '#0080ff', '#004db3', '#002673'];
const depthPalette = colors.map(hex => Cesium.Color.fromCssColorString(hex));
const levelPalette = levelColors.map(hex => Cesium.Color.fromCssColorString(hex));

// Cesium 的公开类型声明未包含底层 Renderer API。
const {Buffer, BufferUsage, VertexArray, ShaderProgram, RenderState, DrawCommand, Pass} = Cesium as any;

const positionShader = `
in vec3 positionHigh;
in vec3 positionLow;
vec4 clipPosition() {
    return czm_modelViewProjectionRelativeToEye * czm_translateRelativeToEye(positionHigh, positionLow);
}
`;

const surfaceVS = `${positionShader}
in float a_z;
in float a_frameA;
in float a_frameB;
uniform float u_blend;
out float v_z;
out float v_value;
void main() {
    gl_Position = clipPosition();
    v_z = a_z;
    v_value = mix(a_frameA, a_frameB, u_blend);
}
`;

const particleVS = `${positionShader}
in float a_z;
in vec2 a_uv;
out float v_z;
out vec2 v_uv;
void main() {
    gl_Position = clipPosition();
    v_z = a_z;
    v_uv = a_uv;
}
`;

const surfaceFS = `
in float v_z;
#ifdef PARTICLES
in vec2 v_uv;
uniform sampler2D u_particles;
uniform vec2 u_particleMin;
uniform vec2 u_particleSize;
#else
in float v_value;
#endif
uniform bool u_elevation;
uniform bool u_scalar;
uniform float u_opacity;
uniform float u_breaks[5];
uniform vec4 u_colors[5];
uniform vec2 u_zRange;
void main() {
    float z = clamp((v_z - u_zRange.x) / max(u_zRange.y - u_zRange.x, 1e-6), 0.0, 1.0);
    vec3 base = vec3(z);
    vec4 result;
    vec4 overlay = vec4(0.0);
#ifdef PARTICLES
    vec2 uv = (v_uv - u_particleMin) / u_particleSize;
    if (all(greaterThanEqual(uv, vec2(0.0))) && all(lessThanEqual(uv, vec2(1.0)))) {
        overlay = texture(u_particles, uv);
    }
#else
    if (u_scalar && v_value >= u_breaks[0]) {
        int level = 0;
        for (int i = 1; i < 5; ++i) {
            if (v_value >= u_breaks[i]) level = i;
        }
        overlay = vec4(u_colors[level].rgb, 1.0);
    }
#endif
    float alpha = overlay.a * u_opacity;
    result = u_elevation ? vec4(mix(base, overlay.rgb, alpha), 1.0) : vec4(overlay.rgb, alpha);
    if (result.a <= 0.0) discard;
    out_FragColor = result;
}
`;

const lineVS = `${positionShader}
void main() { gl_Position = clipPosition(); }
`;
const lineFS = `
uniform vec4 u_lineColor;
void main() { out_FragColor = u_lineColor; }
`;

export class MeshLayer {
    grid = false;
    lineColor = Cesium.Color.WHITE.withAlpha(0.1);
    waterLevel = false;
    elevation = false;
    opacity = 0.8;
    scalar = true;
    breaks = [0.01, 0.5, 1, 2, 3];
    zRange: number[];

    private readonly surface: InstanceType<typeof DrawCommand>;
    private readonly lines: InstanceType<typeof DrawCommand>;
    private readonly bufferA: InstanceType<typeof Buffer>;
    private readonly bufferB: InstanceType<typeof Buffer>;
    private readonly vertexCount: number;
    private frameA?: Float32Array;
    private frameB?: Float32Array;
    private readonly createParticles: (uv: Float32Array) => InstanceType<typeof DrawCommand>;
    private particles?: InstanceType<typeof DrawCommand>;
    private particleUV?: Float32Array;
    private particleTexture?: any;
    private readonly particleMin = new Cesium.Cartesian2(0, 0);
    private readonly particleSize = new Cesium.Cartesian2(1, 1);
    private blend = 0;
    private destroyed = false;

    constructor(private readonly viewer: Cesium.Viewer, data: FloodData) {
        const context = (viewer.scene as any).context;
        const {positions, z, triangles, lines} = data;
        this.vertexCount = z.length;
        // 与 Cesium 相机使用相同的高低位编码；ECEF 已含抬高量。
        const high = new Float32Array(positions.length);
        const low = new Float32Array(positions.length);
        for (let i = 0; i < positions.length; ++i) {
            high[i] = Math.trunc(positions[i] / 65536) * 65536;
            low[i] = positions[i] - high[i];
        }
        let min = Infinity, max = -Infinity;
        for (const height of z) {
            if (height < min) min = height;
            if (height > max) max = height;
        }
        this.zRange = [min, max];
        const boundingVolume = Cesium.BoundingSphere.fromVertices(positions as unknown as number[]);
        const attribute = (index: number, componentsPerAttribute: number, typedArray?: Float32Array) => ({
            index, componentsPerAttribute, componentDatatype: Cesium.ComponentDatatype.FLOAT,
            vertexBuffer: Buffer.createVertexBuffer(typedArray
                ? {context, typedArray, usage: BufferUsage.STATIC_DRAW}
                : {context, sizeInBytes: z.byteLength, usage: BufferUsage.DYNAMIC_DRAW}),
        });
        const positionAttrs = [attribute(0, 3, high), attribute(1, 3, low)];
        const a = attribute(3, 1), b = attribute(4, 1);
        this.bufferA = a.vertexBuffer;
        this.bufferB = b.vertexBuffer;
        const range = new Cesium.Cartesian2();
        const uniformMap = {
            u_particles: () => this.particleTexture ?? context.defaultTexture,
            u_particleMin: () => this.particleMin,
            u_particleSize: () => this.particleSize,
            u_blend: () => this.blend,
            u_elevation: () => this.elevation,
            u_scalar: () => !this.particleTexture && this.scalar && !!this.frameA,
            u_opacity: () => Cesium.Math.clamp(this.opacity, 0, 1),
            u_breaks: () => this.breaks,
            u_colors: () => this.waterLevel ? levelPalette : depthPalette,
            u_lineColor: () => this.lineColor,
            u_zRange: () => Cesium.Cartesian2.fromElements(this.zRange[0], this.zRange[1], range),
        };
        const renderState = RenderState.fromCache({
            blending: Cesium.BlendingState.ALPHA_BLEND,
            depthTest: {enabled: true}, depthMask: false, cull: {enabled: false},
        });
        const meshAttrs = [...positionAttrs, attribute(2, 1, z)];
        const command = (indices: Uint32Array, grid: boolean) => new DrawCommand({
            owner: this, boundingVolume, renderState, uniformMap,
            modelMatrix: Cesium.Matrix4.IDENTITY,
            pass: Pass.TRANSLUCENT,
            primitiveType: grid ? Cesium.PrimitiveType.LINES : Cesium.PrimitiveType.TRIANGLES,
            count: indices.length,
            vertexArray: new VertexArray({
                context,
                attributes: grid ? positionAttrs : [...meshAttrs, a, b],
                indexBuffer: Buffer.createIndexBuffer({
                    context, typedArray: indices, usage: BufferUsage.STATIC_DRAW,
                    indexDatatype: Cesium.IndexDatatype.UNSIGNED_INT,
                }),
            }),
            shaderProgram: ShaderProgram.fromCache({
                context,
                attributeLocations: {positionHigh: 0, positionLow: 1, a_z: 2, a_frameA: 3, a_frameB: 4},
                vertexShaderSource: grid ? lineVS : surfaceVS,
                fragmentShaderSource: grid ? lineFS : surfaceFS,
            }),
        });
        this.surface = command(triangles, false);
        this.lines = command(lines, true);
        // 粒子面复用位置、高程和三角形索引，仅在首次显示时创建 UV 缓冲。
        this.createParticles = uv => new DrawCommand({
            owner: this, boundingVolume, renderState, uniformMap,
            modelMatrix: Cesium.Matrix4.IDENTITY,
            pass: Pass.TRANSLUCENT,
            primitiveType: Cesium.PrimitiveType.TRIANGLES,
            count: this.surface.count,
            vertexArray: new VertexArray({
                context, attributes: [...meshAttrs, attribute(3, 2, uv)],
                indexBuffer: this.surface.vertexArray.indexBuffer,
            }),
            shaderProgram: ShaderProgram.fromCache({
                context,
                attributeLocations: {positionHigh: 0, positionLow: 1, a_z: 2, a_uv: 3},
                vertexShaderSource: particleVS,
                fragmentShaderSource: `#define PARTICLES\n${surfaceFS}`,
            }),
        });
        viewer.scene.primitives.add(this);
    }

    setParticleUV(uv: Float32Array) {
        if (this.destroyed) return;
        if (uv.length !== this.vertexCount * 2) {
            throw new RangeError('粒子 UV 长度与网格顶点数不一致');
        }
        this.particleUV = uv;
        if (this.particleTexture) this.viewer.scene.requestRender();
    }

    setParticleTexture(texture?: any) {
        if (this.destroyed) return;
        this.particleTexture = texture;
        this.viewer.scene.requestRender();
    }

    setParticleView(view: {x0: number; y0: number; x1: number; y1: number}) {
        if (this.destroyed) return;
        const {x0, y0, x1, y1} = view;
        if (x1 <= x0 || y1 <= y0) return;
        Cesium.Cartesian2.fromElements(x0, y0, this.particleMin);
        Cesium.Cartesian2.fromElements(x1 - x0, y1 - y0, this.particleSize);
        if (this.particleTexture) this.viewer.scene.requestRender();
    }

    setFrame(a: Float32Array, b: Float32Array, blend: number) {
        if (this.destroyed) return;
        if (a.length !== this.vertexCount || b.length !== this.vertexCount) {
            throw new RangeError('洪水标量帧长度与网格顶点数不一致');
        }
        // 同一帧对播放时仅更新插值系数，不重复上传顶点数据。
        if (a !== this.frameA) this.bufferA.copyFromArrayView(a);
        if (b !== this.frameB) this.bufferB.copyFromArrayView(b);
        this.frameA = a;
        this.frameB = b;
        this.blend = Cesium.Math.clamp(blend, 0, 1);
        this.viewer.scene.requestRender();
    }

    update(frameState: {commandList: unknown[]; passes: {render: boolean}}) {
        if (this.destroyed || !frameState.passes.render) return;
        if (this.particleTexture && this.opacity > 0 && (this.particles || this.particleUV)) {
            if (this.particleUV) {
                if (this.particles) {
                    this.particles.vertexArray.getAttribute(3).vertexBuffer.copyFromArrayView(this.particleUV);
                } else {
                    this.particles = this.createParticles(this.particleUV);
                }
                this.particleUV = undefined;
            }
            frameState.commandList.push(this.particles);
        } else if (this.elevation || (!this.particleTexture && this.scalar && this.frameA && this.opacity > 0)) {
            frameState.commandList.push(this.surface);
        }
        if (this.grid) frameState.commandList.push(this.lines);
    }

    isDestroyed() {
        return this.destroyed;
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        if (!this.viewer.isDestroyed()) {
            const {primitives} = this.viewer.scene;
            if (!primitives.isDestroyed()) primitives.remove(this);
        }
        // VertexArray 负责释放索引和顶点缓冲，并跳过已释放的共享位置缓冲。
        for (const command of [this.surface, this.lines, this.particles]) {
            if (!command) continue;
            command.vertexArray.destroy();
            command.shaderProgram.destroy();
        }
        // 粒子纹理由调用方持有，默认纹理由 Cesium 管理。
        this.particleTexture = this.particleUV = this.particles = undefined;
        this.frameA = this.frameB = undefined;
    }
}
