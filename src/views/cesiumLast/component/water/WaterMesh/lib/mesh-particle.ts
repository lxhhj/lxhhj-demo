// WaterMesh 粒子流场: WebGL2 GPU 粒子, 直接在非结构三角网格上采样 U/V 速度
//  - lookup 纹理: 5m 网格 → (triangleId, w0, w1, w2)
//  - data0/data1 纹理: 顶点 RGBA32F (R=H, G=Z, B=U, A=V), 帧对插值
//  - 粒子位置用 bbox 归一化 UV; 速度 m/s → 屏幕位移与 twoWater 粒子同语义
//  - 粒子画布(拖尾+速度着色)上传为 Cesium Texture, 供 MeshLayer 片元着色器贴到水面几何
import * as Cesium from "cesium";
import type {MeshMeta} from "./mesh-data";

// 粒子引擎只依赖采样网格、纹理布局和相邻帧，不要求完整的 WaterMesh 数据包。
type ParticleMeta = Pick<MeshMeta, 'triangleCount' | 'vertexTex' | 'triTex' | 'bbox'> & {
    grid: {width: number; height: number};
    ranges: {Z?: {min: number}};
};
interface ParticleFrames {
    locateTime(t: number): {i: number; j: number; blend: number};
    packed(i: number): Float32Array;
}

export interface MeshParticleParams {
    advect?: number;
    speedMax?: number;
    fade?: number;
    life?: number;
    dropRate?: number;
    brightness?: number;
    pointSize?: number;
    blendMode?: "add" | "alpha" | "normal";
    minSpeed?: number;
}

export interface MeshParticleOptions extends MeshParticleParams {
    viewer: Cesium.Viewer;
    meta: ParticleMeta;
    frames: ParticleFrames;
    lookup: Float32Array;
    seedUV: Float32Array;
    /** 种子顶点号列表(与 seedUV 顺序一致), 流向箭头锚点用 */
    seedIds: Uint32Array;
    /** 三角形→顶点号纹理数据 (v0,v1,v2,0), 尺寸 meta.triTex */
    triVerts: Float32Array;
    count?: number;
    onViewChange?: (view: {x0: number; y0: number; x1: number; y1: number}, texture: Cesium.Texture) => void;
}

const SCREEN_PX_PER_MPS = 0.4;
const MAX_CANVAS_SIDE = 4096;
const MIN_CANVAS_SIDE = 96;
const VIEW_PAD = 0.05;
const SUPERSAMPLE = 1.1;
type View = {x0: number; y0: number; x1: number; y1: number; w: number; h: number};

// 公共 GLSL: 由粒子位置(bbox UV)采样三角网速度 (m/s)
const SAMPLE_VEL_GLSL = `
uniform sampler2D u_lookup;
uniform sampler2D u_data0;
uniform sampler2D u_data1;
uniform sampler2D u_triVerts;
uniform float u_blend;
uniform float u_lookupW;
uniform float u_lookupH;
uniform float u_dataW;
uniform float u_triW;
uniform vec2 u_viewMin;
uniform vec2 u_viewSize;

vec2 mixByWet(vec2 va, float wa, vec2 vb, float wb, float t) {
  if (wa > 0.5 && wb > 0.5) return mix(va, vb, t);
  if (wa > 0.5) return va;
  if (wb > 0.5) return vb;
  return vec2(0.0);
}

vec2 sampleVel(vec2 uv, out float wetOut) {
  wetOut = 0.0;
  ivec2 gi = ivec2(clamp(int(floor(uv.x * u_lookupW)), 0, int(u_lookupW) - 1),
                 clamp(int(floor(uv.y * u_lookupH)), 0, int(u_lookupH) - 1));
  vec4 lk = texelFetch(u_lookup, gi, 0);
  if (lk.x < -0.5) return vec2(0.0);
  int tri = int(lk.x);
  int tw = int(u_triW);
  vec4 tv = texelFetch(u_triVerts, ivec2(tri % tw, tri / tw), 0);
  int dw = int(u_dataW);
  vec2 vel = vec2(0.0);
  float anyWet = 0.0;
  for (int k = 0; k < 3; k++) {
    int vid = k == 0 ? int(tv.x) : (k == 1 ? int(tv.y) : int(tv.z));
    ivec2 ti = ivec2(vid % dw, vid / dw);
    vec4 a = texelFetch(u_data0, ti, 0);
    vec4 b = texelFetch(u_data1, ti, 0);
    float wa = step(-9000.0, a.g);
    float wb = step(-9000.0, b.g);
    anyWet = max(anyWet, max(wa, wb));
    vec2 vv = mixByWet(vec2(a.b, a.a), wa, vec2(b.b, b.a), wb, u_blend);
    float w = k == 0 ? lk.y : (k == 1 ? lk.z : lk.w);
    vel += vv * w;
  }
  wetOut = anyWet;
  return vel;
}
`;

const QUAD_VS = `
in vec2 a_uv;
out vec2 v_uv;
void main() {
  v_uv = a_uv;
  gl_Position = vec4(a_uv * 2.0 - 1.0, 0.0, 1.0);
}
`;

const ADVECT_FS = `
${SAMPLE_VEL_GLSL}
uniform sampler2D u_pos;
uniform sampler2D u_seedTex;
uniform vec2 u_seedDim;
uniform float u_seedCount;
uniform float u_adv;
uniform float u_life;
uniform float u_dropRate;
uniform float u_jitterPx;
uniform float u_dt;
uniform float u_t;
uniform vec2 u_canvasWH;

in vec2 v_uv;
out vec4 outColor;

float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123); }

void main() {
  vec4 cur = texture(u_pos, v_uv);
  vec2 pos = cur.xy;
  float age = cur.z;
  float rnd = cur.w;

  float wet;
  vec2 vel = sampleVel(u_viewMin + pos * u_viewSize, wet);
  float speed = length(vel);

  vec2 jit = (vec2(hash(v_uv + vec2(u_t, 0.0)), hash(v_uv + vec2(0.0, u_t))) - 0.5) * u_jitterPx;
  pos += ((vel * u_adv) + jit) / u_canvasWH * (u_dt * 60.0);
  age += u_dt;

  float thr = u_dropRate * (0.5 + rnd);
  if (pos.x < 0.0 || pos.x > 1.0 || pos.y < 0.0 || pos.y > 1.0 || wet < 0.5 || speed < thr || age > u_life) {
    // 每个粒子固定重生点(与 twoWater 原实现一致: 不随 u_t 变化, 避免每次随机跳点造成闪烁)
    float r = hash(v_uv + vec2(0.37));
    int si = int(r * max(u_seedCount, 1.0));
    ivec2 st = ivec2(si % int(u_seedDim.x), si / int(u_seedDim.x));
    pos = texelFetch(u_seedTex, st, 0).xy;
    age = hash(v_uv + vec2(0.5)) * u_life;
    rnd = hash(v_uv + vec2(0.3));
  }
  outColor = vec4(pos, age, rnd);
}
`;

const FADE_FS = `
uniform float u_a;
out vec4 outColor;
void main() {
  outColor = vec4(0.0, 0.0, 0.0, u_a);
}
`;

const POINT_VS = `
${SAMPLE_VEL_GLSL}
uniform sampler2D u_pos;
uniform vec2 u_posDim;
uniform float u_pointSize;
uniform float u_minSpeed;
out float v_speed;

void main() {
  int idx = gl_VertexID;
  ivec2 tc = ivec2(idx % int(u_posDim.x), idx / int(u_posDim.x));
  vec4 cur = texelFetch(u_pos, tc, 0);
  vec2 pos = cur.xy;
  float wet;
  vec2 vel = sampleVel(u_viewMin + pos * u_viewSize, wet);
  float sp = wet > 0.5 ? length(vel) : 0.0;
  if (sp < u_minSpeed) sp = 0.0;
  v_speed = sp;
  gl_Position = vec4(pos.x * 2.0 - 1.0, pos.y * 2.0 - 1.0, 0.0, 1.0);
  gl_PointSize = u_pointSize;
}
`;

const POINT_FS = `
in float v_speed;
out vec4 outColor;
uniform float u_speedMax;
uniform float u_brightness;

vec3 cmap(float k) {
  vec3 c0 = vec3(0.0, 0.30, 0.65), c1 = vec3(0.0, 0.70, 0.90), c2 = vec3(0.20, 0.85, 0.45);
  vec3 c3 = vec3(0.95, 0.85, 0.20), c4 = vec3(0.92, 0.20, 0.15);
  k = clamp(k, 0.0, 1.0);
  if (k < 0.25) return mix(c0, c1, k / 0.25);
  else if (k < 0.5) return mix(c1, c2, (k - 0.25) / 0.25);
  else if (k < 0.75) return mix(c2, c3, (k - 0.5) / 0.25);
  else return mix(c3, c4, (k - 0.75) / 0.25);
}

void main() {
  vec2 pc = gl_PointCoord - 0.5;
  if (dot(pc, pc) > 0.25) discard;
  float k = clamp(v_speed / max(u_speedMax, 1e-3), 0.0, 1.0);
  float a = smoothstep(0.01, 0.08, k);
  outColor = vec4(cmap(k) * a * u_brightness, a);
}
`;

export class MeshParticleFlow {
    readonly canvas: HTMLCanvasElement;
    W: number;
    H: number;
    private gl: WebGL2RenderingContext;
    private viewer: Cesium.Viewer;
    private meta: ParticleMeta;
    private frames: ParticleFrames;
    private seedUV: Float32Array;
    private seedIds: Uint32Array;
    private localSeeds = new Float32Array(0);
    private view: View;
    private lastViewCheck = 0;
    private onViewChange?: MeshParticleOptions["onViewChange"];

    private posDim = 0;
    private count = 0;
    private posA!: WebGLTexture;
    private posB!: WebGLTexture;
    private posFBO!: WebGLFramebuffer;
    private posRead = 0;

    private seedTex!: WebGLTexture;
    private seedW = 256;
    private seedH = 1;
    private seedCount = 0;
    private lookupTex!: WebGLTexture;
    private triVertsTex!: WebGLTexture;
    private dataTex0!: WebGLTexture;
    private dataTex1!: WebGLTexture;
    private dataW: number;
    private dataH: number;
    private triW: number;
    private triH: number;
    private lookupW: number;
    private lookupH: number;

    private quadVAO!: WebGLVertexArrayObject;
    private pointVAO!: WebGLVertexArrayObject;
    private progAdvect!: WebGLProgram;
    private progFade!: WebGLProgram;
    private progPoint!: WebGLProgram;

    private blend = 0;
    private curI = -1;
    private curJ = -1;
    private t = 0;

    // 可调参数 (默认值与 twoWater 粒子面板一致)
    advect = 2.5;
    speedMax = 1.5;
    fade = 0.93;
    life = 6;
    dropRate = 0.02;
    brightness = 1.0;
    pointSize = 1.0;
    minSpeed = 0.001;
    jitterPx = 0.3;
    blendMode: "add" | "alpha" | "normal" = "normal";

    // 流向箭头 (2D 叠加到粒子画布) + 合成画布
    showArrows = true;
    private arrows: { vid: number; u: number; v: number }[] = [];
    private arrowCanvas: HTMLCanvasElement;
    private arrowCtx: CanvasRenderingContext2D;
    private compositeCanvas: HTMLCanvasElement;
    private compositeCtx: CanvasRenderingContext2D;
    private arrowKey = "";

    // Cesium 资源
    private trailTex: Cesium.Texture;
    private preRenderRemover?: () => void;
    private lastNow = 0;
    /** 暂停时 preRender 不推进粒子(标量模式下省 GPU) */
    paused = false;
    private destroyed = false;
    private _loopErr = false;

    constructor(opts: MeshParticleOptions) {
        this.viewer = opts.viewer;
        this.meta = opts.meta;
        this.frames = opts.frames;
        this.seedUV = opts.seedUV;
        this.seedIds = opts.seedIds;
        this.onViewChange = opts.onViewChange;

        this.W = opts.meta.grid.width;
        this.H = opts.meta.grid.height;
        this.view = {x0: 0, y0: 0, x1: 1, y1: 1, w: this.W, h: this.H};
        this.localSeeds = opts.seedUV;
        this.lookupW = opts.meta.grid.width;
        this.lookupH = opts.meta.grid.height;
        this.dataW = opts.meta.vertexTex.width;
        this.dataH = opts.meta.vertexTex.height;
        this.triW = opts.meta.triTex?.width ?? 512;
        this.triH = opts.meta.triTex?.height ?? Math.ceil(opts.meta.triangleCount / 512);

        const canvas = document.createElement("canvas");
        canvas.width = this.W;
        canvas.height = this.H;
        this.canvas = canvas;
        const gl = canvas.getContext("webgl2", {
            preserveDrawingBuffer: true,
            alpha: true,
            premultipliedAlpha: false,
            antialias: false,
        });
        if (!gl) throw new Error("WebGL2 unavailable");
        this.gl = gl;
        if (!gl.getExtension("EXT_color_buffer_float")) {
            throw new Error("缺少 EXT_color_buffer_float, 无法渲染到浮点纹理");
        }
        this.gl.getExtension("OES_texture_float_linear");

        // 箭头/合成画布
        this.arrowCanvas = document.createElement("canvas");
        this.arrowCanvas.width = this.W;
        this.arrowCanvas.height = this.H;
        this.arrowCtx = this.arrowCanvas.getContext("2d")!;
        this.compositeCanvas = document.createElement("canvas");
        this.compositeCanvas.width = this.W;
        this.compositeCanvas.height = this.H;
        this.compositeCtx = this.compositeCanvas.getContext("2d")!;
        this.buildArrowAnchors();

        this.applyParams(opts);
        this.initGL(opts.lookup, opts.triVerts);
        const count = opts.count ?? 262144;
        const d = Math.round(Math.sqrt(count));
        this.posDim = d;
        this.count = d * d;
        this.initPosTextures();
        this.seedParticles();

        // 粒子画布 → Cesium 纹理
        this.trailTex = this.createTrailTexture();
    }

    get texture(): Cesium.Texture {
        return this.trailTex;
    }

    get viewRect(): View {
        return {...this.view};
    }

    private createTrailTexture(): Cesium.Texture {
        const texture = new Cesium.Texture({
            context: this.viewer.scene.context,
            width: this.W,
            height: this.H,
            pixelFormat: Cesium.PixelFormat.RGBA,
            pixelDatatype: Cesium.PixelDatatype.UNSIGNED_BYTE,
            flipY: true,
            sampler: new Cesium.Sampler({
                minificationFilter: Cesium.TextureMinificationFilter.LINEAR_MIPMAP_LINEAR,
                magnificationFilter: Cesium.TextureMagnificationFilter.LINEAR,
                wrapS: Cesium.TextureWrap.CLAMP_TO_EDGE,
                wrapT: Cesium.TextureWrap.CLAMP_TO_EDGE,
                maximumAnisotropy: 8,
            }),
        });
        texture.generateMipmap();
        return texture;
    }

    /** 相机视域裁到模型范围，分辨率以实际屏幕投影像素为准。 */
    private computeView(): View | null {
        const scene = this.viewer.scene;
        const canvas = scene.canvas;
        if (!canvas.clientWidth || !canvas.clientHeight) return null;
        const rect = scene.camera.computeViewRectangle(scene.globe.ellipsoid);
        if (!rect) return null;
        const b = this.meta.bbox;
        const toU = (lon: number) => (lon - b.west) / (b.east - b.west);
        const toV = (lat: number) => (lat - b.south) / (b.north - b.south);
        const west = Cesium.Math.toDegrees(rect.west);
        const east = Cesium.Math.toDegrees(rect.east);
        const south = Cesium.Math.toDegrees(rect.south);
        const north = Cesium.Math.toDegrees(rect.north);
        const padU = (east - west) / (b.east - b.west) * VIEW_PAD;
        const padV = (north - south) / (b.north - b.south) * VIEW_PAD;
        const x0 = Math.max(0, toU(west) - padU);
        const x1 = Math.min(1, toU(east) + padU);
        const y0 = Math.max(0, toV(south) - padV);
        const y1 = Math.min(1, toV(north) + padV);
        if (x1 <= x0 || y1 <= y0) return null;

        const project = (u: number, v: number) => Cesium.SceneTransforms.worldToWindowCoordinates(
            scene, Cesium.Cartesian3.fromDegrees(
                b.west + u * (b.east - b.west), b.south + v * (b.north - b.south),
                this.meta.ranges.Z?.min ?? 150
            )
        );
        const sw = project(x0, y0), se = project(x1, y0), nw = project(x0, y1);
        const dpr = window.devicePixelRatio || 1;
        const screenW = sw && se ? Cesium.Cartesian2.distance(sw, se) : canvas.clientWidth;
        const screenH = sw && nw ? Cesium.Cartesian2.distance(sw, nw) : canvas.clientHeight;
        const w = Math.min(MAX_CANVAS_SIDE, Math.max(MIN_CANVAS_SIDE,
            Math.round(Math.max(screenW * dpr * SUPERSAMPLE, (x1 - x0) * this.lookupW))));
        const h = Math.min(MAX_CANVAS_SIDE, Math.max(MIN_CANVAS_SIDE,
            Math.round(Math.max(screenH * dpr * SUPERSAMPLE, (y1 - y0) * this.lookupH))));
        return {x0, y0, x1, y1, w, h};
    }

    private updateView(now: number) {
        if (now - this.lastViewCheck < 150) return;
        this.lastViewCheck = now;
        const next = this.computeView();
        if (!next) {
            if (this.seedCount) {
                this.seedCount = 0;
                this.onViewChange?.(this.view, this.trailTex);
            }
            return;
        }
        const old = this.view;
        const sizeChanged = Math.abs(next.w - old.w) > old.w * 0.15 ||
            Math.abs(next.h - old.h) > old.h * 0.15;
        const domainChanged = Math.abs(next.x0 - old.x0) > (old.x1 - old.x0) * 0.1 ||
            Math.abs(next.y0 - old.y0) > (old.y1 - old.y0) * 0.1 ||
            Math.abs(next.x1 - old.x1) > (old.x1 - old.x0) * 0.1 ||
            Math.abs(next.y1 - old.y1) > (old.y1 - old.y0) * 0.1;
        if (!sizeChanged && !domainChanged) return;
        const previousTexture = this.trailTex;
        // 只在超过阈值时重分配纹理；其余情况下视域变了但画布尺寸保持实际值。
        if (!sizeChanged) { next.w = this.W; next.h = this.H; }
        this.view = next;
        if (sizeChanged) {
            this.W = next.w;
            this.H = next.h;
            this.canvas.width = this.W;
            this.canvas.height = this.H;
            this.arrowCanvas.width = this.W;
            this.arrowCanvas.height = this.H;
            this.compositeCanvas.width = this.W;
            this.compositeCanvas.height = this.H;
            this.trailTex = this.createTrailTexture();
        } else {
            // 平移时抛弃上一视域的拖尾，防止残影跳位。
            this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, null);
            this.gl.viewport(0, 0, this.W, this.H);
            this.gl.clearColor(0, 0, 0, 0);
            this.gl.clear(this.gl.COLOR_BUFFER_BIT);
        }
        this.updateLocalSeeds();
        this.buildArrowAnchors();
        this.arrowKey = "";
        this.onViewChange?.(next, this.trailTex);
        if (sizeChanged && !previousTexture.isDestroyed()) previousTexture.destroy();
    }

    applyParams(p: MeshParticleParams) {
        if (p.advect !== undefined) this.advect = p.advect;
        if (p.speedMax !== undefined) this.speedMax = p.speedMax;
        if (p.fade !== undefined) this.fade = p.fade;
        if (p.life !== undefined) this.life = p.life;
        if (p.dropRate !== undefined) this.dropRate = p.dropRate;
        if (p.brightness !== undefined) this.brightness = p.brightness;
        if (p.pointSize !== undefined) this.pointSize = p.pointSize;
        if (p.blendMode !== undefined) this.blendMode = p.blendMode;
        if (p.minSpeed !== undefined) this.minSpeed = p.minSpeed;
    }

    private compile(type: number, src: string): WebGLShader {
        const gl = this.gl;
        const s = gl.createShader(type)!;
        gl.shaderSource(s, "#version 300 es\nprecision highp float;\nprecision highp int;\n" + src);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
            throw new Error("shader: " + gl.getShaderInfoLog(s));
        }
        return s;
    }

    private program(vs: string, fs: string): WebGLProgram {
        const gl = this.gl;
        const p = gl.createProgram()!;
        gl.attachShader(p, this.compile(gl.VERTEX_SHADER, vs));
        gl.attachShader(p, this.compile(gl.FRAGMENT_SHADER, fs));
        gl.linkProgram(p);
        if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
            throw new Error("link: " + gl.getProgramInfoLog(p));
        }
        return p;
    }

    private mkFloatTex(w: number, h: number, data?: Float32Array | null): WebGLTexture {
        const gl = this.gl;
        const t = gl.createTexture()!;
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, w, h, 0, gl.RGBA, gl.FLOAT, data ?? null);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        return t;
    }

    private initGL(lookup: Float32Array, triVerts: Float32Array) {
        const gl = this.gl;
        this.quadVAO = gl.createVertexArray()!;
        gl.bindVertexArray(this.quadVAO);
        const qb = gl.createBuffer()!;
        gl.bindBuffer(gl.ARRAY_BUFFER, qb);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
        gl.bindVertexArray(null);
        this.pointVAO = gl.createVertexArray()!;

        this.progAdvect = this.program(QUAD_VS, ADVECT_FS);
        this.progFade = this.program(QUAD_VS, FADE_FS);
        this.progPoint = this.program(POINT_VS, POINT_FS);

        // lookup: W*H*4 RGBA float32
        this.lookupTex = this.mkFloatTex(this.lookupW, this.lookupH, lookup);
        // 三角形→顶点号 (v0,v1,v2,0)
        this.triVertsTex = this.mkFloatTex(this.triW, this.triH, triVerts);
        // data textures (init all sentinel)
        const initData = new Float32Array(this.dataW * this.dataH * 4).fill(-9999);
        this.dataTex0 = this.mkFloatTex(this.dataW, this.dataH, initData);
        this.dataTex1 = this.mkFloatTex(this.dataW, this.dataH, initData);

        // seed texture: 数组 bbox UV → RGBA32F (r=u, g=v)
        const n = this.seedUV.length / 2;
        this.seedCount = n;
        this.seedW = 256;
        this.seedH = Math.max(1, Math.ceil(n / this.seedW));
        const seedData = new Float32Array(this.seedW * this.seedH * 4);
        for (let i = 0; i < n; i++) {
            seedData[i * 4] = this.seedUV[i * 2];
            seedData[i * 4 + 1] = this.seedUV[i * 2 + 1];
        }
        this.seedTex = this.mkFloatTex(this.seedW, this.seedH, seedData);

        this.posFBO = gl.createFramebuffer()!;
    }

    private initPosTextures() {
        const gl = this.gl;
        this.posA = this.mkFloatTex(this.posDim, this.posDim, null);
        this.posB = this.mkFloatTex(this.posDim, this.posDim, null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.posFBO);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.posA, 0);
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
            throw new Error("浮点帧缓冲不完整 (需要 EXT_color_buffer_float)");
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }

    /** 更新视口内的重生点；无湿点视口暂停粒子而不是从域外播种。 */
    private updateLocalSeeds() {
        const {x0, y0, x1, y1} = this.view;
        const dw = x1 - x0, dh = y1 - y0;
        const local: number[] = [];
        for (let i = 0; i < this.seedUV.length; i += 2) {
            const u = this.seedUV[i], v = this.seedUV[i + 1];
            if (u >= x0 && u <= x1 && v >= y0 && v <= y1) {
                local.push((u - x0) / dw, (v - y0) / dh);
            }
        }
        this.localSeeds = Float32Array.from(local);
        this.seedCount = local.length / 2;
        const seedData = new Float32Array(this.seedW * this.seedH * 4);
        for (let i = 0; i < this.seedCount; i++) {
            seedData[i * 4] = local[i * 2];
            seedData[i * 4 + 1] = local[i * 2 + 1];
        }
        const gl = this.gl;
        gl.bindTexture(gl.TEXTURE_2D, this.seedTex);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, this.seedW, this.seedH, gl.RGBA, gl.FLOAT, seedData);
        if (this.seedCount) this.seedParticles();
    }

    /** CPU 复位: 每个粒子随机落在当前可视域内的种子点 */
    seedParticles() {
        const gl = this.gl;
        const n = this.posDim * this.posDim;
        const sc = this.localSeeds.length / 2;
        if (!sc) return;
        const data = new Float32Array(n * 4);
        for (let i = 0; i < n; i++) {
            const k = (Math.random() * sc) | 0;
            data[i * 4] = this.localSeeds[k * 2];
            data[i * 4 + 1] = this.localSeeds[k * 2 + 1];
            data[i * 4 + 2] = Math.random() * this.life;
            data[i * 4 + 3] = Math.random();
        }
        gl.bindTexture(gl.TEXTURE_2D, this.posA);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, this.posDim, this.posDim, gl.RGBA, gl.FLOAT, data);
        gl.bindTexture(gl.TEXTURE_2D, this.posB);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, this.posDim, this.posDim, gl.RGBA, gl.FLOAT, data);
        this.posRead = 0;
    }

    private uploadData(tex: WebGLTexture, data: Float32Array) {
        const gl = this.gl;
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, this.dataW, this.dataH, gl.RGBA, gl.FLOAT, data);
    }

    /** 时刻(相对秒): 更新帧对纹理与 blend */
    setTime(t: number) {
        const {i, j, blend} = this.frames.locateTime(t);
        this.blend = blend;
        if (i !== this.curI || j !== this.curJ) {
            this.curI = i;
            this.curJ = j;
            this.uploadData(this.dataTex0, this.frames.packed(i));
            this.uploadData(this.dataTex1, this.frames.packed(j));
        }
    }

    private loc(p: WebGLProgram, n: string) {
        return this.gl.getUniformLocation(p, n);
    }

    private uf(p: WebGLProgram, n: string, v: number) {
        const l = this.loc(p, n);
        if (l) this.gl.uniform1f(l, v);
    }

    private uv2(p: WebGLProgram, n: string, x: number, y: number) {
        const l = this.loc(p, n);
        if (l) this.gl.uniform2f(l, x, y);
    }

    private bindTex(p: WebGLProgram, name: string, tex: WebGLTexture, unit: number) {
        const gl = this.gl;
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        const l = this.loc(p, name);
        if (l) gl.uniform1i(l, unit);
    }

    /** 绑定速度采样所需公共纹理/统一变量 */
    private bindField(p: WebGLProgram) {
        this.bindTex(p, "u_lookup", this.lookupTex, 2);
        this.bindTex(p, "u_data0", this.dataTex0, 3);
        this.bindTex(p, "u_data1", this.dataTex1, 4);
        this.bindTex(p, "u_triVerts", this.triVertsTex, 5);
        this.uf(p, "u_blend", this.blend);
        this.uf(p, "u_lookupW", this.lookupW);
        this.uf(p, "u_lookupH", this.lookupH);
        this.uf(p, "u_dataW", this.dataW);
        this.uf(p, "u_triW", this.triW);
        this.uv2(p, "u_viewMin", this.view.x0, this.view.y0);
        this.uv2(p, "u_viewSize", this.view.x1 - this.view.x0, this.view.y1 - this.view.y0);
    }

    step(dt = 1 / 60) {
        const gl = this.gl;
        this.t = (this.t + dt) % 1000.0;
        const read = this.posRead === 0 ? this.posA : this.posB;
        const write = this.posRead === 0 ? this.posB : this.posA;

        // 1) 粒子推进 (ping-pong FBO)
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.posFBO);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, write, 0);
        gl.viewport(0, 0, this.posDim, this.posDim);
        gl.disable(gl.BLEND);
        gl.useProgram(this.progAdvect);
        gl.bindVertexArray(this.quadVAO);
        this.bindTex(this.progAdvect, "u_pos", read, 0);
        this.bindTex(this.progAdvect, "u_seedTex", this.seedTex, 1);
        this.bindField(this.progAdvect);
        this.uv2(this.progAdvect, "u_seedDim", this.seedW, this.seedH);
        this.uf(this.progAdvect, "u_seedCount", this.seedCount);
        this.uf(this.progAdvect, "u_adv", this.advect * SCREEN_PX_PER_MPS);
        this.uf(this.progAdvect, "u_life", this.life);
        this.uf(this.progAdvect, "u_dropRate", this.dropRate);
        this.uf(this.progAdvect, "u_jitterPx", this.jitterPx);
        this.uf(this.progAdvect, "u_dt", dt);
        this.uf(this.progAdvect, "u_t", this.t);
        this.uv2(this.progAdvect, "u_canvasWH", this.W, this.H);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        this.posRead = 1 - this.posRead;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);

        // 2) 画布: 拖尾擦除 + 绘制粒子
        gl.viewport(0, 0, this.W, this.H);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        gl.useProgram(this.progFade);
        gl.bindVertexArray(this.quadVAO);
        this.uf(this.progFade, "u_a", 1.0 - this.fade);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

        const latest = this.posRead === 0 ? this.posA : this.posB;
        switch (this.blendMode) {
            case "add": gl.blendFunc(gl.ONE, gl.ONE); break;
            case "alpha": gl.blendFunc(gl.SRC_ALPHA, gl.ONE); break;
            default: gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        }
        gl.useProgram(this.progPoint);
        gl.bindVertexArray(this.pointVAO);
        this.bindTex(this.progPoint, "u_pos", latest, 0);
        this.bindField(this.progPoint);
        this.uv2(this.progPoint, "u_posDim", this.posDim, this.posDim);
        this.uf(this.progPoint, "u_pointSize", this.pointSize);
        this.uf(this.progPoint, "u_minSpeed", this.minSpeed);
        this.uf(this.progPoint, "u_speedMax", this.speedMax);
        this.uf(this.progPoint, "u_brightness", this.brightness);
        gl.drawArrays(gl.POINTS, 0, this.count);
        gl.disable(gl.BLEND);
        gl.bindVertexArray(null);
    }

    /** 选取流向箭头锚点: 当前视口中的种子按 16px 格分桶 */
    private buildArrowAnchors() {
        const block = 16;
        const bw = Math.ceil(this.W / block);
        const bh = Math.ceil(this.H / block);
        const seen = new Set<number>();
        const out: { vid: number; u: number; v: number }[] = [];
        const n = this.seedUV.length / 2;
        const {x0, y0, x1, y1} = this.view;
        for (let i = 0; i < n; i++) {
            const u = this.seedUV[i * 2];
            const v = this.seedUV[i * 2 + 1];
            if (u < x0 || u > x1 || v < y0 || v > y1) continue;
            const localU = (u - x0) / (x1 - x0);
            const localV = (v - y0) / (y1 - y0);
            const gx = Math.min(bw - 1, Math.floor(localU * bw));
            const gy = Math.min(bh - 1, Math.floor(localV * bh));
            const k = gy * bw + gx;
            if (seen.has(k)) continue;
            seen.add(k);
            out.push({vid: this.seedIds[i], u: localU, v: localV});
        }
        this.arrows = out;
    }

    setShowArrows(v: boolean) {
        this.showArrows = v;
        this.arrowKey = "";
    }

    private cmapCss(k: number): string {
        const c = [[0, 76.5, 165.75], [0, 178.5, 229.5], [51, 216.75, 114.75], [242.25, 216.75, 51], [234.6, 51, 38.25]];
        const stops = [[0, 0, 0, 0], [0.25, 1, 1, 1], [0.5, 2, 2, 2], [0.75, 3, 3, 3], [1, 4, 4, 4]];
        k = Math.min(Math.max(k, 0), 1);
        let i = 0;
        while (i < 3 && k > stops[i + 1][0]) i++;
        const t = (k - stops[i][0]) / (stops[i + 1][0] - stops[i][0]);
        const a = c[stops[i][1]], b = c[stops[i + 1][1]];
        const r = Math.round(a[0] + (b[0] - a[0]) * t);
        const g = Math.round(a[1] + (b[1] - a[1]) * t);
        const bl = Math.round(a[2] + (b[2] - a[2]) * t);
        return `rgb(${r},${g},${bl})`;
    }

    /** 按当前帧对/插值系数重绘箭头画布(仅在时间或开关变化时重算) */
    private updateArrowsIfNeeded() {
        const key = `${this.curI}:${this.curJ}:${this.blend.toFixed(2)}`;
        if (key === this.arrowKey) return;
        this.arrowKey = key;
        const ctx = this.arrowCtx;
        ctx.clearRect(0, 0, this.W, this.H);
        if (!this.showArrows || !this.arrows.length) return;
        const p0 = this.frames.packed(this.curI);
        const p1 = this.frames.packed(this.curJ);
        const smax = Math.max(this.speedMax, 1e-3);
        ctx.lineCap = "round";
        for (const ar of this.arrows) {
            const o = ar.vid * 4;
            const z0 = p0[o + 1], z1 = p1[o + 1];
            const w0 = z0 > -9000 ? 1 : 0, w1 = z1 > -9000 ? 1 : 0;
            if (!w0 && !w1) continue;
            let U: number, V: number;
            if (w0 && w1) {
                U = p0[o + 2] + (p1[o + 2] - p0[o + 2]) * this.blend;
                V = p0[o + 3] + (p1[o + 3] - p0[o + 3]) * this.blend;
            } else if (w0) { U = p0[o + 2]; V = p0[o + 3]; }
            else { U = p1[o + 2]; V = p1[o + 3]; }
            const speed = Math.hypot(U, V);
            if (speed < 0.02) continue;
            const k = Math.min(speed / smax, 1);
            const len = 5 + k * 11;
            const px = ar.u * this.W;
            const py = (1 - ar.v) * this.H;
            const ang = Math.atan2(-V, U);
            const headL = Math.min(6, Math.max(3, len * 0.42));
            const headW = headL * 0.85;
            ctx.save();
            ctx.translate(px, py);
            ctx.rotate(ang);
            ctx.strokeStyle = this.cmapCss(k);
            ctx.fillStyle = this.cmapCss(k);
            ctx.lineWidth = 1.3;
            ctx.beginPath();
            ctx.moveTo(0, 0);
            ctx.lineTo(len - headL * 0.6, 0);
            ctx.stroke();
            ctx.beginPath();
            ctx.moveTo(len, 0);
            ctx.lineTo(len - headL, -headW);
            ctx.lineTo(len - headL, headW);
            ctx.closePath();
            ctx.fill();
            ctx.restore();
        }
    }

    /** 合成粒子画布 + 箭头画布 → 传给 Cesium Texture */
    private composeAndUpload() {
        const ctx = this.compositeCtx;
        ctx.clearRect(0, 0, this.W, this.H);
        ctx.drawImage(this.canvas, 0, 0);
        if (this.showArrows) {
            this.updateArrowsIfNeeded();
            ctx.drawImage(this.arrowCanvas, 0, 0);
        }
        this.trailTex.copyFrom({source: this.compositeCanvas});
        this.trailTex.generateMipmap();
    }

    /** 注册 Cesium preRender 循环: 每帧推进粒子并把画布拷入 Cesium Texture */
    start() {
        if (this.preRenderRemover) return;
        this.preRenderRemover = this.viewer.scene.preRender.addEventListener(() => {
            if (this.destroyed || this.paused) { this.lastNow = 0; return; }
            try {
                const now = performance.now();
                this.updateView(now);
                if (!this.seedCount) return;
                const dt = this.lastNow ? Math.min((now - this.lastNow) / 1000, 0.1) : 1 / 60;
                this.lastNow = now;
                this.step(dt);
                this.composeAndUpload();
            } catch (e) {
                if (!this._loopErr) {
                    console.error("[mesh-particle] loop error", e);
                    this._loopErr = true;
                }
            }
        });
    }

    reseed() {
        this.seedParticles();
    }

    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.preRenderRemover?.();
        try {
            this.trailTex.isDestroyed() || this.trailTex.destroy();
        } catch (e) { /* ignore */ }
        const gl = this.gl;
        try {
            gl.getExtension("WEBGL_lose_context")?.loseContext();
        } catch (e) { /* ignore */ }
        this.canvas.remove();
    }
}
