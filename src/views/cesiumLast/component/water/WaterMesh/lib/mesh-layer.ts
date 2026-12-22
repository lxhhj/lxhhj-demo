// WaterMesh 标量渲染层: Cesium 自定义 Primitive, 直接渲染非结构三角网格
//  - 顶点值: RGBA32F 纹理 (R=H, G=Z, B=U, A=V, 干区=-9999), 按顶点号 texelFetch
//  - 帧对插值: u_tex0 / u_tex1 + u_blend
//  - 水面高度: positionLow + normal * Z (ECEF(0) + 大地法向 * 高程 数学上精确等于 ECEF(lon,lat,Z))
//  - 变量: H / Vel / U / V / Z; U/V 使用发散色带
//  - 可选网格线叠加(三角网边线, 复用同一套高度)
import * as Cesium from "cesium";
import {FrameTextures} from "./frame-textures";
import type {FrameStore, MeshGeometry, MeshMeta} from "./mesh-data";
import {variableDisplayRange} from "./mesh-data";

export type MeshScalarVar = "H" | "Vel" | "U" | "V" | "Z";
export type MeshDisplayMode = MeshScalarVar | "particle";

const VAR_CODE: Record<MeshScalarVar, number> = {H: 0, Vel: 1, U: 2, V: 3, Z: 4};
const PARTICLE_MODE = 5;

const WGS84_A = 6378137.0;
const WGS84_F = 1 / 298.257223563;
const WGS84_E2 = WGS84_F * (2 - WGS84_F);

/** 高/低位拆分 (同 cz-fixed flood-primitives 的 doubleToTwoFloats), 配合 czm_translateRelativeToEye */
function splitHighLow(v: number): [number, number] {
    if (v >= 0) {
        const i = 65536 * Math.floor(v / 65536);
        return [i, v - i];
    }
    const i = 65536 * Math.floor(-v / 65536);
    return [-i, v + i];
}

const SURFACE_VS = `
uniform sampler2D u_tex0;
uniform sampler2D u_tex1;
uniform float u_blend;
uniform float u_texW;
uniform float u_zFallback;

in vec3 positionHigh;
in vec3 positionLow;
in vec3 a_normal;
in float a_index;
in vec2 a_uv;

out vec2 v_uv;
out vec4 v_data;
out float v_wet;

float mixWet(float a, float wa, float b, float wb, float t) {
  if (wa > 0.5 && wb > 0.5) return mix(a, b, t);
  if (wa > 0.5) return a;
  if (wb > 0.5) return b;
  return 0.0;
}

void main() {
  int col = int(mod(a_index, u_texW));
  int row = int(floor(a_index / u_texW));
  ivec2 tc = ivec2(col, row);
  vec4 d0 = texelFetch(u_tex0, tc, 0);
  vec4 d1 = texelFetch(u_tex1, tc, 0);
  float wet0 = step(-9000.0, d0.g);
  float wet1 = step(-9000.0, d1.g);
  v_wet = max(wet0, wet1);
  float H = mixWet(d0.r, wet0, d1.r, wet1, u_blend);
  float Z = mixWet(d0.g, wet0, d1.g, wet1, u_blend);
  float U = mixWet(d0.b, wet0, d1.b, wet1, u_blend);
  float V = mixWet(d0.a, wet0, d1.a, wet1, u_blend);
  v_data = vec4(H, Z, U, V);
  float z0 = wet0 > 0.5 ? d0.g : u_zFallback;
  float z1 = wet1 > 0.5 ? d1.g : u_zFallback;
  float h = mix(z0, z1, u_blend);
  v_uv = a_uv;
  vec3 low2 = positionLow + a_normal * h;
  vec4 positionRelativeToEye = czm_translateRelativeToEye(positionHigh, low2);
  vec4 positionEC = czm_modelViewRelativeToEye * positionRelativeToEye;
  gl_Position = czm_projection * positionEC;
}
`;

const SURFACE_FS = `
uniform float u_mode;
uniform float u_min;
uniform float u_max;
uniform float u_alpha;
uniform sampler2D u_particles;
uniform vec2 u_particleMin;
uniform vec2 u_particleSize;

in vec2 v_uv;
in vec4 v_data;
in float v_wet;

vec3 seqColor(float k) {
  vec3 c0 = vec3(0.0, 0.13, 0.40);
  vec3 c1 = vec3(0.0, 0.55, 0.85);
  vec3 c2 = vec3(0.20, 0.75, 0.30);
  vec3 c3 = vec3(0.95, 0.85, 0.20);
  vec3 c4 = vec3(0.85, 0.10, 0.10);
  k = clamp(k, 0.0, 1.0);
  if (k < 0.25) return mix(c0, c1, k / 0.25);
  else if (k < 0.5) return mix(c1, c2, (k - 0.25) / 0.25);
  else if (k < 0.75) return mix(c2, c3, (k - 0.5) / 0.25);
  return mix(c3, c4, (k - 0.75) / 0.25);
}

vec3 divColor(float s) {
  vec3 cNeg = vec3(0.16, 0.42, 0.85);
  vec3 cMid = vec3(0.96, 0.96, 0.96);
  vec3 cPos = vec3(0.86, 0.20, 0.12);
  if (s < 0.0) return mix(cMid, cNeg, clamp(-s, 0.0, 1.0));
  return mix(cMid, cPos, clamp(s, 0.0, 1.0));
}

void main() {
  if (u_mode > 4.5) {
    vec2 uv = (v_uv - u_particleMin) / u_particleSize;
    if (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) discard;
    vec4 pc = texture(u_particles, uv);
    float a = pc.a * u_alpha;
    if (a < 0.004) discard;
    out_FragColor = vec4(pc.rgb, a);
    return;
  }
  if (v_wet < 0.5) discard;
  float v;
  if (u_mode < 0.5) v = v_data.x;
  else if (u_mode < 1.5) v = length(v_data.zw);
  else if (u_mode < 2.5) v = v_data.z;
  else if (u_mode < 3.5) v = v_data.w;
  else v = v_data.y;
  if (u_mode > 1.5 && u_mode < 3.5) {
    float k = (v - u_min) / max(u_max - u_min, 1e-6);
    vec3 c = divColor(clamp(k * 2.0 - 1.0, -1.0, 1.0));
    out_FragColor = vec4(c, u_alpha);
  } else {
    if (v < u_min + 0.01) discard;
    float k = clamp((v - u_min) / max(u_max - u_min, 1e-6), 0.0, 1.0);
    out_FragColor = vec4(seqColor(k), u_alpha);
  }
}
`;

const LINE_VS = `
uniform sampler2D u_tex0;
uniform sampler2D u_tex1;
uniform float u_blend;
uniform float u_texW;
uniform float u_zFallback;
uniform float u_lineOffset;

in vec3 positionHigh;
in vec3 positionLow;
in vec3 a_normal;
in float a_index;

void main() {
  int col = int(mod(a_index, u_texW));
  int row = int(floor(a_index / u_texW));
  ivec2 tc = ivec2(col, row);
  vec4 d0 = texelFetch(u_tex0, tc, 0);
  vec4 d1 = texelFetch(u_tex1, tc, 0);
  float wet0 = step(-9000.0, d0.g);
  float wet1 = step(-9000.0, d1.g);
  float z0 = wet0 > 0.5 ? d0.g : u_zFallback;
  float z1 = wet1 > 0.5 ? d1.g : u_zFallback;
  float h = mix(z0, z1, u_blend) + u_lineOffset;
  vec3 low2 = positionLow + a_normal * h;
  vec4 positionRelativeToEye = czm_translateRelativeToEye(positionHigh, low2);
  vec4 positionEC = czm_modelViewRelativeToEye * positionRelativeToEye;
  gl_Position = czm_projection * positionEC;
}
`;

const LINE_FS = `
uniform vec4 u_gridColor;
void main() {
  out_FragColor = u_gridColor;
}
`;

/** 按较小顶点号分桶，桶内用索引串起已写入的边；0 表示链尾。 */
export function gridIndices(triangles: Uint32Array, vertexCount: number) {
    const heads = new Uint32Array(vertexCount);
    const next = new Uint32Array(triangles.length);
    const indices = new Uint32Array(triangles.length * 2);
    let length = 0;
    function add(a: number, b: number) {
        if (a === b) return;
        const lo = Math.min(a, b), hi = Math.max(a, b);
        for (let edge = heads[lo]; edge; edge = next[edge - 1]) {
            if (indices[edge * 2 - 1] === hi) return;
        }
        next[length / 2] = heads[lo];
        indices[length++] = lo;
        indices[length++] = hi;
        heads[lo] = length / 2;
    }
    for (let k = 0; k < triangles.length; k += 3) {
        const a = triangles[k], b = triangles[k + 1], c = triangles[k + 2];
        add(a, b);
        add(a, c);
        add(b, c);
    }
    return indices.subarray(0, length);
}

export interface MeshLayerOptions {
    viewer: Cesium.Viewer;
    meta: MeshMeta;
    mesh: MeshGeometry;
    frames: FrameStore;
}

export class MeshLayer {
    readonly meta: MeshMeta;
    readonly viewer: Cesium.Viewer;
    private frames: FrameStore;
    private context: Cesium.Context;

    // 静态 GPU 资源
    private buffers: Cesium.Buffer[] = [];
    private surfaceVA!: Cesium.VertexArray;
    private lineVA!: Cesium.VertexArray;
    private surfaceProgram!: Cesium.ShaderProgram;
    private lineProgram!: Cesium.ShaderProgram;
    private surfaceRS!: Cesium.RenderState;
    private lineRS!: Cesium.RenderState;
    private surfaceCommand!: Cesium.DrawCommand;
    private lineCommand!: Cesium.DrawCommand;
    private boundingSphere!: Cesium.BoundingSphere;

    // 动态纹理
    private dataTex0!: Cesium.Texture;
    private dataTex1!: Cesium.Texture;
    private particleTex!: Cesium.Texture;
    private placeholderTex!: Cesium.Texture;
    private particleMin = new Cesium.Cartesian2(0, 0);
    private particleSize = new Cesium.Cartesian2(1, 1);

    // 动态状态 (uniform getter 直接读这些字段)
    private blend = 0;
    private textures!: FrameTextures<Cesium.Texture>;
    private varCode = 0;
    private modeCode = 0;
    private minVal = 0;
    private maxVal = 1;
    private alpha = 1;
    private showGrid = true;
    private visible = true;
    private destroyed = false;
    private texW: number;
    private texH: number;
    private zFallback: number;
    // 近似原内部边两次叠加的透明度；单次绘制的外边界也会略亮。
    private gridColor = Cesium.Color.WHITE.withAlpha(1 - (1 - 0.15) ** 2);
    private lineOffset = 0.25;
    private meshRef: MeshGeometry;

    constructor(opts: MeshLayerOptions) {
        this.viewer = opts.viewer;
        this.meta = opts.meta;
        this.frames = opts.frames;
        this.meshRef = opts.mesh;
        this.context = opts.viewer.scene.context;
        this.texW = opts.meta.vertexTex.width;
        this.texH = opts.meta.vertexTex.height;
        // 干顶点高度兜底: 低于最低水位, 让边界三角形沉入地形以下
        this.zFallback = (opts.meta.ranges.Z?.min ?? 0) - 10;
        this.initResources();
        this.setVariable("H");
    }

    private initResources() {
        const ctx = this.context;
        const meta = this.meta;
        const {lonLat, triangles} = this.meshRef!;
        const N = meta.vertexCount;
        const M = meta.triangleCount;
        const {west, south, east, north} = meta.bbox;
        const dLon = east - west;
        const dLat = north - south;
        const RAD = Math.PI / 180;

        // ---- 顶点属性: ECEF(h=0) 高低位 + 法向 + 顶点号 + bbox UV ----
        const hi = new Float32Array(N * 3);
        const lo = new Float32Array(N * 3);
        const nrm = new Float32Array(N * 3);
        const idxAttr = new Float32Array(N);
        const uvAttr = new Float32Array(N * 2);
        for (let i = 0; i < N; i++) {
            const lonDeg = lonLat[i * 2];
            const latDeg = lonLat[i * 2 + 1];
            const lon = lonDeg * RAD;
            const lat = latDeg * RAD;
            const cosLat = Math.cos(lat), sinLat = Math.sin(lat);
            const cosLon = Math.cos(lon), sinLon = Math.sin(lon);
            const nRad = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
            const x = nRad * cosLat * cosLon;
            const y = nRad * cosLat * sinLon;
            const z = nRad * (1 - WGS84_E2) * sinLat;
            const [hx, lx] = splitHighLow(x);
            const [hy, ly] = splitHighLow(y);
            const [hz, lz] = splitHighLow(z);
            const i3 = i * 3;
            hi[i3] = hx; hi[i3 + 1] = hy; hi[i3 + 2] = hz;
            lo[i3] = lx; lo[i3 + 1] = ly; lo[i3 + 2] = lz;
            nrm[i3] = cosLat * cosLon;
            nrm[i3 + 1] = cosLat * sinLon;
            nrm[i3 + 2] = sinLat;
            idxAttr[i] = i;
            uvAttr[i * 2] = (lonDeg - west) / dLon;
            uvAttr[i * 2 + 1] = (latDeg - south) / dLat;
        }
        const mkAttrBuf = (arr: Float32Array) => {
            const b = Cesium.Buffer.createVertexBuffer({
                context: ctx,
                typedArray: arr,
                usage: Cesium.BufferUsage.STATIC_DRAW,
            });
            this.buffers.push(b);
            return b;
        };
        const posHighBuf = mkAttrBuf(hi);
        const posLowBuf = mkAttrBuf(lo);
        const normalBuf = mkAttrBuf(nrm);
        const indexAttrBuf = mkAttrBuf(idxAttr);
        const uvBuf = mkAttrBuf(uvAttr);

        // 面索引
        const triIndexBuf = Cesium.Buffer.createIndexBuffer({
            context: ctx,
            typedArray: new Uint32Array(triangles),
            usage: Cesium.BufferUsage.STATIC_DRAW,
            indexDatatype: Cesium.IndexDatatype.UNSIGNED_INT,
        });
        this.buffers.push(triIndexBuf);
        const lineIdx = gridIndices(triangles, N);
        const lineIndexBuf = Cesium.Buffer.createIndexBuffer({
            context: ctx,
            typedArray: lineIdx,
            usage: Cesium.BufferUsage.STATIC_DRAW,
            indexDatatype: Cesium.IndexDatatype.UNSIGNED_INT,
        });
        this.buffers.push(lineIndexBuf);

        const attributeLocations = {
            positionHigh: 0,
            positionLow: 1,
            a_normal: 2,
            a_index: 3,
            a_uv: 4,
        } as const;
        const mkAttributes = () => [
            {
                index: 0, vertexBuffer: posHighBuf, componentDatatype: Cesium.ComponentDatatype.FLOAT,
                componentsPerAttribute: 3, normalize: false,
            },
            {
                index: 1, vertexBuffer: posLowBuf, componentDatatype: Cesium.ComponentDatatype.FLOAT,
                componentsPerAttribute: 3, normalize: false,
            },
            {
                index: 2, vertexBuffer: normalBuf, componentDatatype: Cesium.ComponentDatatype.FLOAT,
                componentsPerAttribute: 3, normalize: false,
            },
            {
                index: 3, vertexBuffer: indexAttrBuf, componentDatatype: Cesium.ComponentDatatype.FLOAT,
                componentsPerAttribute: 1, normalize: false,
            },
            {
                index: 4, vertexBuffer: uvBuf, componentDatatype: Cesium.ComponentDatatype.FLOAT,
                componentsPerAttribute: 2, normalize: false,
            },
        ];
        this.surfaceVA = new Cesium.VertexArray({
            context: ctx,
            attributes: mkAttributes(),
            indexBuffer: triIndexBuf,
            attributeLocations: {...attributeLocations},
        });
        this.lineVA = new Cesium.VertexArray({
            context: ctx,
            attributes: mkAttributes(),
            indexBuffer: lineIndexBuf,
            attributeLocations: {...attributeLocations},
        });

        // ---- 着色器 ----
        this.surfaceProgram = Cesium.ShaderProgram.fromCache({
            context: ctx,
            vertexShaderSource: SURFACE_VS,
            fragmentShaderSource: SURFACE_FS,
            attributeLocations: {...attributeLocations},
        });
        this.lineProgram = Cesium.ShaderProgram.fromCache({
            context: ctx,
            vertexShaderSource: LINE_VS,
            fragmentShaderSource: LINE_FS,
            attributeLocations: {
                positionHigh: 0, positionLow: 1, a_normal: 2, a_index: 3,
            },
        });

        // ---- 纹理 ----
        const sampler = new Cesium.Sampler({
            minificationFilter: Cesium.TextureMinificationFilter.NEAREST,
            magnificationFilter: Cesium.TextureMagnificationFilter.NEAREST,
            wrapS: Cesium.TextureWrap.CLAMP_TO_EDGE,
            wrapT: Cesium.TextureWrap.CLAMP_TO_EDGE,
        });
        const mkDataTex = () => new Cesium.Texture({
            context: ctx,
            source: {
                width: this.texW,
                height: this.texH,
                arrayBufferView: new Float32Array(this.texW * this.texH * 4).fill(-9999),
            },
            pixelFormat: Cesium.PixelFormat.RGBA,
            pixelDatatype: Cesium.PixelDatatype.FLOAT,
            flipY: false,
            sampler,
        });
        this.dataTex0 = mkDataTex();
        this.dataTex1 = mkDataTex();
        this.textures = new FrameTextures(this.dataTex0, this.dataTex1,
            (tex, id) => this.uploadTexture(tex, this.frames.packed(id)));
        this.placeholderTex = new Cesium.Texture({
            context: ctx,
            source: {width: 1, height: 1, arrayBufferView: new Uint8Array(4)},
            pixelFormat: Cesium.PixelFormat.RGBA,
            pixelDatatype: Cesium.PixelDatatype.UNSIGNED_BYTE,
            flipY: false,
        });
        this.particleTex = this.placeholderTex;

        // ---- 包围球 ----
        const corners = [
            Cesium.Cartesian3.fromDegrees(west, south, 0),
            Cesium.Cartesian3.fromDegrees(east, south, 0),
            Cesium.Cartesian3.fromDegrees(east, north, 0),
            Cesium.Cartesian3.fromDegrees(west, north, 0),
            Cesium.Cartesian3.fromDegrees(west, south, 200),
            Cesium.Cartesian3.fromDegrees(east, south, 200),
            Cesium.Cartesian3.fromDegrees(east, north, 200),
            Cesium.Cartesian3.fromDegrees(west, north, 200),
        ];
        this.boundingSphere = Cesium.BoundingSphere.fromPoints(corners);
        this.boundingSphere.radius += 200;

        // ---- 渲染状态 ----
        const blendState = {
            enabled: true,
            equationRgb: Cesium.BlendEquation.ADD,
            equationAlpha: Cesium.BlendEquation.ADD,
            functionSourceRgb: Cesium.BlendFunction.SOURCE_ALPHA,
            functionSourceAlpha: Cesium.BlendFunction.SOURCE_ALPHA,
            functionDestinationRgb: Cesium.BlendFunction.ONE_MINUS_SOURCE_ALPHA,
            functionDestinationAlpha: Cesium.BlendFunction.ONE_MINUS_SOURCE_ALPHA,
        };
        this.surfaceRS = Cesium.RenderState.fromCache({
            blending: blendState,
            depthTest: {enabled: true},
            depthMask: false,
            cull: {enabled: false},
        });
        this.lineRS = Cesium.RenderState.fromCache({
            blending: blendState,
            depthTest: {enabled: true},
            depthMask: false,
            cull: {enabled: false},
        });

        // ---- DrawCommand ----
        const uniformMap = {
            u_tex0: () => this.textures.first,
            u_tex1: () => this.textures.second,
            u_blend: () => this.blend,
            u_texW: () => this.texW,
            u_zFallback: () => this.zFallback,
            u_mode: () => this.modeCode,
            u_min: () => this.minVal,
            u_max: () => this.maxVal,
            u_alpha: () => this.alpha,
            u_particles: () => this.particleTex,
            u_particleMin: () => this.particleMin,
            u_particleSize: () => this.particleSize,
            u_gridColor: () => this.gridColor,
            u_lineOffset: () => this.lineOffset,
        };
        this.surfaceCommand = new Cesium.DrawCommand({
            vertexArray: this.surfaceVA,
            shaderProgram: this.surfaceProgram,
            uniformMap,
            renderState: this.surfaceRS,
            modelMatrix: Cesium.Matrix4.IDENTITY,
            pass: Cesium.Pass.TRANSLUCENT,
            count: M * 3,
            primitiveType: Cesium.PrimitiveType.TRIANGLES,
            boundingVolume: this.boundingSphere,
            owner: this,
        });
        this.lineCommand = new Cesium.DrawCommand({
            vertexArray: this.lineVA,
            shaderProgram: this.lineProgram,
            uniformMap,
            renderState: this.lineRS,
            modelMatrix: Cesium.Matrix4.IDENTITY,
            pass: Cesium.Pass.TRANSLUCENT,
            count: lineIdx.length,
            primitiveType: Cesium.PrimitiveType.LINES,
            boundingVolume: this.boundingSphere,
            owner: this,
        });
    }

    /** 网格几何(由构造时传入) */
    static create(opts: MeshLayerOptions): MeshLayer {
        return new MeshLayer(opts);
    }

    update(frameState: Cesium.FrameState) {
        if (this.destroyed || !this.visible) return;
        frameState.commandList.push(this.surfaceCommand);
        if (this.showGrid) frameState.commandList.push(this.lineCommand);
    }

    isDestroyed() {
        return this.destroyed;
    }

    get show() {
        return this.visible;
    }

    set show(v: boolean) {
        this.visible = v;
    }

    /** 时刻(相对秒) → 相邻帧对与插值系数; 帧对变化时上传纹理 */
    setTime(t: number) {
        const {i, j, blend} = this.frames.locateTime(t);
        this.blend = blend;
        this.textures.update(i, j);
    }

    private uploadTexture(tex: Cesium.Texture, data: Float32Array) {
        tex.copyFrom({
            source: {width: this.texW, height: this.texH, arrayBufferView: data},
        });
    }

    /** 选择显示变量; 同步设置色阶范围 */
    setVariable(variable: MeshScalarVar) {
        this.varCode = VAR_CODE[variable];
        this.modeCode = VAR_CODE[variable];
        const range = variableDisplayRange(this.meta, variable);
        this.minVal = range.min;
        this.maxVal = range.max;
    }

    /** 切换到粒子流(由外部提供粒子画布纹理) */
    setParticleMode(on: boolean) {
        this.modeCode = on ? PARTICLE_MODE : this.varCode;
    }

    setParticleTexture(tex?: Cesium.Texture) {
        this.particleTex = tex ?? this.placeholderTex;
    }

    setParticleView(view: {x0: number; y0: number; x1: number; y1: number}) {
        this.particleMin.x = view.x0;
        this.particleMin.y = view.y0;
        this.particleSize.x = view.x1 - view.x0;
        this.particleSize.y = view.y1 - view.y0;
    }

    setOpacity(a: number) {
        this.alpha = Math.min(Math.max(a, 0), 1);
    }

    setShowGrid(show: boolean) {
        this.showGrid = show;
    }

    getRange() {
        return {min: this.minVal, max: this.maxVal};
    }

    flyTo() {
        const [lon, lat] = this.meta.center;
        // 相机高 7500m: 整个 1.9×3.8km 网格完整入屏(垂直 fov≈32°)
        this.viewer.camera.setView({
            destination: Cesium.Cartesian3.fromDegrees(lon, lat, 7500),
            orientation: {heading: 0, pitch: Cesium.Math.toRadians(-90), roll: 0},
        });
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        if (this.dataTex0 && !this.dataTex0.isDestroyed()) this.dataTex0.destroy();
        if (this.dataTex1 && !this.dataTex1.isDestroyed()) this.dataTex1.destroy();
        if (this.placeholderTex && !this.placeholderTex.isDestroyed()) this.placeholderTex.destroy();
        if (this.surfaceVA && !this.surfaceVA.isDestroyed()) this.surfaceVA.destroy();
        if (this.lineVA && !this.lineVA.isDestroyed()) this.lineVA.destroy();
        if (this.surfaceProgram && !this.surfaceProgram.isDestroyed()) this.surfaceProgram.destroy();
        if (this.lineProgram && !this.lineProgram.isDestroyed()) this.lineProgram.destroy();
        for (const b of this.buffers) {
            if (b && !b.isDestroyed()) b.destroy();
        }
        this.buffers = [];
    }
}
