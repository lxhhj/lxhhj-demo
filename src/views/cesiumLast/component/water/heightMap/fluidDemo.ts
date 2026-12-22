/**
 * @description 流体体渲染
 */
import * as Cesium from "cesium";
import {createParams, colorToLinear} from "./params";

// 捕抓高度图时正交相机覆盖的高程范围(米)，需容纳全球地形
const CAPTURE_MIN_HEIGHT = -1000;
const CAPTURE_MAX_HEIGHT = 15000;

export class FluidRenderer {
    static DEFAULTS = {
        width: 1024,
        height: 1024,
        extent: 10000,
        lonLat: [120.20998865783179, 30.13650797533829]
    };

    constructor(viewer, options = {}) {
        if (!viewer) throw new Error("Cesium Viewer is required");

        this.viewer = viewer;
        this.params = options.params || createParams();
        this._initConfiguration(options);
        this._initState();
        this._createResources();
        this._setupRenderPipeline();
    }

    // 初始化配置参数
    _initConfiguration(options) {
        const extent = options.extent || FluidRenderer.DEFAULTS.extent;
        this.config = {
            resolution: new Cesium.Cartesian2(
                options.width || FluidRenderer.DEFAULTS.width,
                options.height || FluidRenderer.DEFAULTS.height
            ),
            extent: extent,
            // z 与 heightRange 在高度图捕抓后按实际地形自动拟合
            dimensions: new Cesium.Cartesian3(extent, extent, 0),
            heightRange: {min: 0, max: 0},
            lonLat: options.lonLat || [...FluidRenderer.DEFAULTS.lonLat]
        };
    }

    // 初始化运行状态
    _initState() {
        this._isActive = true;
        this._time = 0;
        this._startTime = performance.now();
        this._simFrame = -1; // 模拟步号，步号为 0 时按当前水深初始化
        this._source = undefined;
        this.sourceEntity = undefined;
    }

    // 创建图形资源
    _createResources() {
        this._createTextures();
        this.heightMapCamera = this._createOrthographicCamera();
        this._fitHeightRange(this._generateHeightMapTexture());
        this._createDebugVisualization();
    }

    // 创建处理纹理
    _createTextures() {
        const createFloatTexture = () => {
            return RenderUtil.createTexture({
                context: this.viewer.scene.context,
                width: this.config.resolution.x,
                height: this.config.resolution.y,
                pixelFormat: Cesium.PixelFormat.RGBA,
                pixelDatatype: Cesium.PixelDatatype.FLOAT,
                arrayBufferView: new Float32Array(
                    this.config.resolution.x *
                    this.config.resolution.y * 4
                )
            });
        };

        this.textures = {
            A: createFloatTexture(),
            B: createFloatTexture(),
            C: createFloatTexture(),
            D: createFloatTexture()
        };
    }

    // 生成高度图纹理，并回读地形高程范围 {min, max}
    _generateHeightMapTexture() {
        const context = this.viewer.scene.context;
        const width = this.config.resolution.x;
        const height = this.config.resolution.y;
        const fbo = RenderUtil.createDepthFramebuffer(context, width, height);

        // 保存原始状态
        const passState = this.viewer.scene._view.passState;
        const originalCamera = this.viewer.scene.camera;
        const originalFramebuffer = passState.framebuffer;
        const originalViewport = passState.viewport;
        // 配置渲染状态
        passState.viewport = new Cesium.BoundingRectangle(0, 0, width, height);
        passState.framebuffer = fbo;
        this.viewer.scene.camera = this.heightMapCamera;

        // 新建的帧缓冲深度附件内容未定义，必须先清除，否则地形片元只有零星几行能通过深度测试
        Cesium.ClearCommand.ALL.execute(context, passState);

        // 在渲染深度预处理前添加着色器处理
        this._processHeightMapShaders();
        // 执行深度渲染
        this._renderDepthPrepass(passState);
        // 把地形命令还原为基础程序，避免影响场景的正常渲染和下一次采集
        this._swappedPrograms.forEach(([command, program]) => command.shaderProgram = program);
        this._swappedPrograms = undefined;

        // 归约出高程范围，用于自动拟合盒体高度
        const range = this._reduceHeightRange(context, fbo.getColorTexture(0));

        // 创建高度图纹理
        const heightMap = RenderUtil.createTexture({
            context: context,
            width: width,
            height: height,
            flipY: false,
            pixelFormat: Cesium.PixelFormat.RGBA,
            pixelDatatype: Cesium.PixelDatatype.FLOAT
        });

        // 拷贝数据到高度图纹理
        const copyFBO = RenderUtil.createFramebuffer(context, heightMap);
        this._copyTexture(fbo.getColorTexture(0), copyFBO);

        // 恢复原始状态
        passState.framebuffer = originalFramebuffer;
        passState.viewport = originalViewport;
        this.viewer.scene.camera = originalCamera;

        // 捕抓用的临时帧缓冲不再需要
        copyFBO.destroy();
        fbo.destroy();

        this._heightMap = heightMap;
        return range;
    }

    // 求高度图的最小/最大高程 {min, max}：在 GPU 上两级归约到 1 个像素，编码进 RGBA8 再回读。
    // 不直接回读 float 帧缓冲，该回读在部分显卡/驱动上会得到错行的数据
    _reduceHeightRange(context, heightTexture) {
        const size = this.config.resolution.x;
        const blocks = 32;                               // 第一级输出的边长
        const blockSize = Math.ceil(size / blocks);      // 每个输出像素负责的输入像素边长
        const blockTexture = RenderUtil.createTexture({
            context: context,
            width: blocks,
            height: blocks,
            pixelFormat: Cesium.PixelFormat.RGBA,
            pixelDatatype: Cesium.PixelDatatype.FLOAT,
            arrayBufferView: new Float32Array(blocks * blocks * 4)
        });
        const resultTexture = RenderUtil.createTexture({context: context, width: 1, height: 1});
        let min, max;
        try {
            RenderUtil.runFullscreenPass(context, `
                uniform sampler2D u_src;
                in vec2 v_textureCoordinates;
                void main() {
                    ivec2 base = ivec2(gl_FragCoord.xy) * ${blockSize};
                    float mn = 1.0e9;
                    float mx = -1.0e9;
                    for (int j = 0; j < ${blockSize}; j++)
                    for (int i = 0; i < ${blockSize}; i++) {
                        float h = texelFetch(u_src, min(base + ivec2(i, j), ivec2(${size - 1})), 0).r;
                        // 未渲染到地形的像素为 0，跳过
                        if (h != 0.0) { mn = min(mn, h); mx = max(mx, h); }
                    }
                    out_FragColor = vec4(mn, mx, 0.0, 1.0);
                }`, blockTexture, {u_src: () => heightTexture});
            RenderUtil.runFullscreenPass(context, `
                uniform sampler2D u_src;
                in vec2 v_textureCoordinates;
                void main() {
                    float mn = 1.0e9;
                    float mx = -1.0e9;
                    for (int j = 0; j < ${blocks}; j++)
                    for (int i = 0; i < ${blocks}; i++) {
                        vec2 v = texelFetch(u_src, ivec2(i, j), 0).rg;
                        mn = min(mn, v.x);
                        mx = max(mx, v.y);
                    }
                    // 归一化到捕抓高程范围后以 16 位定点存入 RGBA
                    float a = clamp((mn - (${CAPTURE_MIN_HEIGHT}.0)) / ${CAPTURE_MAX_HEIGHT - CAPTURE_MIN_HEIGHT}.0, 0.0, 1.0) * 65535.0;
                    float b = clamp((mx - (${CAPTURE_MIN_HEIGHT}.0)) / ${CAPTURE_MAX_HEIGHT - CAPTURE_MIN_HEIGHT}.0, 0.0, 1.0) * 65535.0;
                    out_FragColor = vec4(floor(a / 256.0), mod(a, 256.0), floor(b / 256.0), mod(b, 256.0)) / 255.0;
                }`, resultTexture, {u_src: () => blockTexture});

            const framebuffer = RenderUtil.createFramebuffer(context, resultTexture);
            const bytes = context.readPixels({framebuffer: framebuffer});
            framebuffer.destroy();
            const toHeight = (hi, lo) =>
                (hi * 256 + lo) / 65535 * (CAPTURE_MAX_HEIGHT - CAPTURE_MIN_HEIGHT) + CAPTURE_MIN_HEIGHT;
            min = toHeight(bytes[0], bytes[1]);
            max = toHeight(bytes[2], bytes[3]);
        } finally {
            blockTexture.destroy();
            resultTexture.destroy();
        }
        // 没有有效地形数据时回退到固定范围
        if (!(min < max)) {
            min = 0;
            max = 1000;
        }
        return {min, max};
    }

    // 按地形高程拟合盒体：盒底在最低高程之下，盒顶留出水头空间
    _fitHeightRange({min, max}) {
        const bottom = Math.floor(min) - 1;
        const top = Math.ceil(max) + Math.max(10, (max - min) * 0.1);
        this.config.heightRange = {min: bottom, max: top};
        this.config.dimensions.z = top - bottom;
    }

    // 执行深度预渲染
    _renderDepthPrepass(passState) {
        const frameState = this.viewer.scene.frameState;

        // 更新相机状态
        frameState.camera = this.heightMapCamera;
        this.viewer.scene.frameState.context.uniformState.updateCamera(this.heightMapCamera);

        // 执行渲染命令
        const commands = this._getDepthRenderCommands();
        commands.forEach(cmd => cmd.execute(this.viewer.scene.context, passState));
    }

    // 创建调试实体
    _createDebugVisualization() {
        this.debugEntity = this.viewer.entities.add({
            position: Cesium.Cartesian3.fromDegrees(
                ...this.config.lonLat,
                this.config.heightRange.min + this.config.dimensions.z / 2
            ),
            box: {
                dimensions: this.config.dimensions,
                fill: false,
                outline: true,
                outlineColor: Cesium.Color.WHITE
            }
        });
        this.setShowBox(this.params.showBox);
    }

    // 显示/隐藏范围框
    setShowBox(show) {
        if (this.debugEntity) this.debugEntity.show = show;
    }

    // 地形起伏（最高减最低，米），水深滑块的范围按它设置
    get relief() {
        return this.config.heightRange.max - this.config.heightRange.min;
    }

    // 重置模拟：下一步重新按当前水深初始化
    reset() {
        this._simFrame = -1;
    }

    // 设置水深（最低处的深度，米）并立即按新水位重新填充
    setWaterDepth(depth) {
        this.params.waterDepth = Math.max(depth, 0);
        this.reset();
    }

    // 设置点状水源，uv 为范围框内的归一化坐标（u 向东，v 向南）
    setSource(u, v) {
        this._source = {
            u: Cesium.Math.clamp(u, 0, 1),
            v: Cesium.Math.clamp(v, 0, 1)
        };
        const position = this._sourceToWorld(this._source.u, this._source.v);
        if (this.sourceEntity) {
            this.sourceEntity.position = position;
        } else {
            this.sourceEntity = this.viewer.entities.add({
                position: position,
                point: {
                    pixelSize: 10,
                    color: Cesium.Color.YELLOW,
                    outlineColor: Cesium.Color.BLACK,
                    outlineWidth: 2,
                    disableDepthTestDistance: Number.POSITIVE_INFINITY
                }
            });
        }
    }

    // 清除水源
    clearSource() {
        this._source = undefined;
        if (this.sourceEntity) {
            this.viewer.entities.remove(this.sourceEntity);
            this.sourceEntity = undefined;
        }
    }

    // 水源 uv 对应的世界坐标，放在盒顶之上便于看到
    _sourceToWorld(u, v) {
        const enuMatrix = Cesium.Transforms.eastNorthUpToFixedFrame(
            Cesium.Cartesian3.fromDegrees(...this.config.lonLat, 0)
        );
        return Cesium.Matrix4.multiplyByPoint(
            enuMatrix,
            new Cesium.Cartesian3(
                (u - 0.5) * this.config.extent,
                (0.5 - v) * this.config.extent,
                this.config.heightRange.min + this.config.dimensions.z
            ),
            new Cesium.Cartesian3()
        );
    }

    // 设置渲染管线
    _setupRenderPipeline() {
        this._createSimulationPass();
        this._createMainRenderPass();
        this._startRenderLoop();
    }

    // 每帧执行的模拟步数
    _stepsPerFrame() {
        return this.params.paused ? 0 : Math.round(this.params.simSpeed);
    }

    // 模拟通道的公共Uniform
    _getSimUniforms() {
        const params = this.params;
        const config = this.config;
        const scratchFluid = new Cesium.Cartesian4();
        const scratchSim = new Cesium.Cartesian4();
        const scratchSource = new Cesium.Cartesian4();
        return {
            iFrame: () => this._simFrame,
            fluidParam: () => Cesium.Cartesian4.fromElements(
                params.flowDamping, params.flowStrength, 0.0001, 0, scratchFluid),
            // x 水深（盒底到水面的高度）、y 降雨、z 蒸发（后两者为半步增量），均归一化到盒高
            simParam: () => {
                const z = config.dimensions.z;
                return Cesium.Cartesian4.fromElements(
                    params.waterDepth / z, params.rain / z * 0.5, params.evaporation / z * 0.5, 0, scratchSim);
            },
            // xy 水源uv、z 半径、w 流量（半步增量），均归一化
            sourceParam: () => {
                const source = this._source;
                return Cesium.Cartesian4.fromElements(
                    source ? source.u : 0,
                    source ? source.v : 0,
                    params.sourceRadius / config.extent,
                    source ? params.sourceRate / config.dimensions.z * 0.5 : 0,
                    scratchSource);
            },
            minHeight: () => config.heightRange.min,
            maxHeight: () => config.heightRange.max,
            heightMap: () => this._heightMap,
        };
    }

    // 创建模拟通道
    _createSimulationPass() {
        const textures = this.textures;
        this.simulationPass = new SimulationPrimitive(this, [
            {
                output: textures.A,
                inputs: [textures.C, textures.D],
                shaderSource: BufferA,
                onStepStart: () => { this._simFrame += 1; }
            },
            {output: textures.B, inputs: [textures.A, textures.D], shaderSource: BufferB},
            {output: textures.C, inputs: [textures.A, textures.B], shaderSource: BufferC},
            {output: textures.D, inputs: [textures.C, textures.B], shaderSource: BufferD}
        ]);
    }

    // 创建主渲染通道
    _createMainRenderPass() {

        const modelMatrix = generateModelMatrix(
            [...this.config.lonLat, this.config.heightRange.min + this.config.dimensions.z / 2],
            [90, 0, 0],
            [this.config.dimensions.x, this.config.dimensions.z, this.config.dimensions.y]);
        this.mainRenderPass = new CustomPrimitive({
            commandType: 'Draw',
            uniformMap: this._getMainRenderUniforms(),
            vertexShaderSource: this._getVertexShader(),
            fragmentShaderSource: new Cesium.ShaderSource({
                sources: [Command, renderShaderSource]
            }),
            geometry: this._createBoxGeometry(),
            modelMatrix: modelMatrix,
            attributeLocations: this._getAttributeLocations(),
            rawRenderState: this._createRenderState()
        });
    }

    // 获取主渲染Uniform
    _getMainRenderUniforms() {
        const params = this.params;
        const config = this.config;
        const scratchColor = new Cesium.Color();
        // 场景为 HDR 时颜色缓冲为线性空间，面板颜色需先转线性
        const colorUniform = (hex) => {
            const scratch = new Cesium.Cartesian3();
            return () => {
                const color = colorToLinear(hex(), scratchColor, this.viewer.scene.highDynamicRange);
                return Cesium.Cartesian3.fromElements(color.red, color.green, color.blue, scratch);
            };
        };
        const pack4 = (values) => {
            const scratch = new Cesium.Cartesian4();
            return () => Cesium.Cartesian4.fromElements(...values(), scratch);
        };
        return {
            iTime: () => this._time,
            iResolution: () => config.resolution,
            iChannel0: () => this.textures.C,
            // 取该 uniform 时帧缓冲已绑定且场景已绘制完。MSAA 下颜色纹理只是上一帧的 resolve 结果(含水体，
            // 采样它会形成反馈把地形逐帧"吃掉")，所以先把当前帧不含水体的场景色 resolve 进去再采样
            colorTexture: () => {
                const scene = this.viewer.scene;
                const manager = scene.view.globeDepth.colorFramebufferManager;
                const passes = scene.frameState.passes;
                if (scene.msaaSamples > 1 && !passes.pick && !passes.depth) {
                    manager.prepareTextures(scene.context, false);
                    // blit 会解绑绘制帧缓冲，需重新绑回 MSAA 渲染帧缓冲
                    manager.framebuffer._bind();
                }
                return manager.getColorTexture();
            },
            u_heightScale: () => config.dimensions.z,
            u_lengthScale: () => config.extent,
            u_water: pack4(() => [params.turbidity, params.foam, params.foamWidth, params.refraction]),
            u_waterColor: colorUniform(() => params.waterColor),
            u_wave: pack4(() => [params.waveStrength, params.waveScale, params.waveSpeed,
                Cesium.Math.toRadians(params.waveDir)]),
            u_skyColor: colorUniform(() => params.skyColor),
            u_horizonColor: colorUniform(() => params.horizonColor),
            u_sunColor: colorUniform(() => params.sunColor),
            u_reflect: pack4(() => [params.reflectivity, params.specIntensity, params.specShininess, 0]),
        };
    }

    // 启动渲染循环
    _startRenderLoop() {
        this.removePostRender = this.viewer.scene.postRender.addEventListener(() => {
            if (!this._isActive) return;

            this._time = (performance.now() - this._startTime) / 1000;
        });

        this.viewer.scene.primitives.add(this.simulationPass);
        this.viewer.scene.primitives.add(this.mainRenderPass);
    }


    // 屏幕坐标转世界坐标
    _screenToWorld(screenPos) {
        const ray = this.viewer.camera.getPickRay(screenPos);
        return this.viewer.scene.globe.pick(ray, this.viewer.scene);
    }

    // 创建正交投影相机
    _createOrthographicCamera() {
        const camera = new Cesium.Camera(this.viewer.scene);
        camera.frustum = new Cesium.OrthographicOffCenterFrustum();

        const [lon, lat] = this.config.lonLat;
        const center = Cesium.Cartesian3.fromDegrees(lon, lat, 0);
        const enuMatrix = Cesium.Transforms.eastNorthUpToFixedFrame(center);

        // 配置视锥体，覆盖范围需容纳全球地形
        const frustum = camera.frustum;
        frustum.near = 0.01;
        frustum.far = CAPTURE_MAX_HEIGHT - CAPTURE_MIN_HEIGHT;
        frustum.left = -this.config.extent / 2;
        frustum.right = this.config.extent / 2;
        frustum.bottom = -this.config.extent / 2;
        frustum.top = this.config.extent / 2;

        // 计算相机方位
        const dir = Cesium.Matrix4.getColumn(enuMatrix, 2, new Cesium.Cartesian3());
        Cesium.Cartesian3.negate(dir, dir);
        const up = Cesium.Matrix4.getColumn(enuMatrix, 1, new Cesium.Cartesian3());
        const right = Cesium.Matrix4.getColumn(enuMatrix, 0, new Cesium.Cartesian3());

        // 定位相机位置：从最高高程处垂直向下看
        const offset = Cesium.Cartesian3.multiplyByScalar(dir, -CAPTURE_MAX_HEIGHT, new Cesium.Cartesian3());
        camera.position = Cesium.Cartesian3.add(center, offset, new Cesium.Cartesian3());
        camera.direction = dir;
        camera.up = up;
        camera.right = right;

        return camera;
    }

    // 销毁资源
    destroy() {
        if (!this._isActive) return;
        this._isActive = false;
        this.removePostRender?.();
        [this.mainRenderPass, this.simulationPass].forEach(p =>
            this.viewer.scene.primitives.remove(p)
        );

        this.viewer.entities.remove(this.debugEntity);
        this.debugEntity = undefined;
        this.clearSource();

        Object.values(this.textures).forEach(tex => tex.destroy());
        this._heightMap.destroy();
    }

    /* 纹理拷贝方法 */
    _copyTexture(sourceTexture, targetFBO) {
        const context = this.viewer.scene.context;
        const frameState = this.viewer.scene.frameState;
        const passState = this.viewer.scene.view.passState;

        const drawCommand = context.createViewportQuadCommand(
            `uniform sampler2D u_texToCopy;
            in vec2 v_textureCoordinates;
            void main() {
                out_FragColor = texture(u_texToCopy, vec2(v_textureCoordinates.x, 1.0 - v_textureCoordinates.y));
            }`,
            {
                uniformMap: {
                    u_texToCopy: () => sourceTexture
                },
                owner: this
            }
        );

        // 保存原始状态
        const originalFramebuffer = passState.framebuffer;

        // 执行拷贝
        passState.framebuffer = targetFBO;
        drawCommand.execute(context, passState);

        // 恢复状态
        passState.framebuffer = originalFramebuffer;
    }

    /* 获取地形深度渲染命令 */
    _getDepthRenderCommands() {
        const commands = [];
        const frustumCommandsList = this.viewer.scene._view.frustumCommandsList;
        for (let i = 0; i < frustumCommandsList.length; ++i) {
            const frustumCommands = frustumCommandsList[i];
            const length = frustumCommands.indices[2];
            if (length > 0) {
                commands.push(...frustumCommands.commands[2].slice(0, length));
            }
        }
        return commands;
    }

    /* 高度图着色器处理 */
    _processHeightMapShaders() {
        // 计算逆ENU矩阵，地形图元的模型矩阵为单位阵，逆ENU直接把世界坐标转到本地东北天坐标
        this._inverseEnuMatrix = Cesium.Matrix4.inverse(
            Cesium.Transforms.eastNorthUpToFixedFrame(
                Cesium.Cartesian3.fromDegrees(...this.config.lonLat, 0)
            ),
            new Cesium.Matrix4()
        );

        const frameState = this.viewer.scene.frameState;
        const commands = this._getDepthRenderCommands();
        // 地形命令是池化复用的，相机高度变化后同一条命令可能换成另一种着色器变体，
        // 所以每次都按当前的基础程序派生（着色器缓存按基础程序去重），并在采集后还原
        this._swappedPrograms = commands.map(command => [command, command.shaderProgram]);
        commands.forEach(command => {
            command.uniformMap.u_inverseEnuMatrix = () => this._inverseEnuMatrix;
            command.shaderProgram = this._getDerivedShaderProgram(
                frameState.context,
                command.shaderProgram,
                'Height_Map'
            );
        });
    }

    /* 创建派生着色器程序 */
    _getDerivedShaderProgram(context, baseShaderProgram, passName) {
        let derivedProgram = context.shaderCache.getDerivedShaderProgram(
            baseShaderProgram,
            passName
        );

        if (!Cesium.defined(derivedProgram)) {
            derivedProgram = this._createHeightMapShaderProgram(
                context,
                baseShaderProgram,
                passName
            );
        }

        return derivedProgram;
    }

    /* 生成高度图专用着色器 */
    _createHeightMapShaderProgram(context, baseShaderProgram, passName) {
        // 修改片段着色器源码
        const newFS = this._modifyFragmentShader(baseShaderProgram.fragmentShaderSource);

        return context.shaderCache.createDerivedShaderProgram(
            baseShaderProgram,
            passName,
            {
                vertexShaderSource: baseShaderProgram.vertexShaderSource,
                fragmentShaderSource: newFS,
                attributeLocations: baseShaderProgram._attributeLocations
            }
        );
    }

    /* 修改片段着色器 */
    _modifyFragmentShader(originalFS) {
        const modifiedSources = originalFS.sources.map(source =>
            Cesium.ShaderSource.replaceMain(source, "czm_heightMap_main")
        );

        modifiedSources.push(`
            uniform mat4 u_inverseEnuMatrix;
            void main() {
                czm_heightMap_main();
                vec3 posMC = (u_inverseEnuMatrix * vec4(v_positionMC, 1.0)).xyz;
                out_FragColor = vec4(posMC.z, out_FragColor.gb, 1.0);
            }
        `);

        return new Cesium.ShaderSource({
            sources: modifiedSources,
            defines: originalFS.defines
        });
    }


    /* 创建流体几何体 */
    _createBoxGeometry() {
        return Cesium.BoxGeometry.createGeometry(
            Cesium.BoxGeometry.fromDimensions({
                vertexFormat: Cesium.VertexFormat.POSITION_AND_ST,
                dimensions: new Cesium.Cartesian3(1, 1, 1)
            })
        );
    }

    /* 获取属性位置映射 */
    _getAttributeLocations() {
        return Cesium.GeometryPipeline.createAttributeLocations(
            this._createBoxGeometry()
        );
    }

    /* 创建渲染状态配置 */
    _createRenderState() {
        return Cesium.RenderState.fromCache({
            cull: {
                enabled: false,
                face: Cesium.CullFace.BACK
            },
            depthRange: { near: 0, far: 1 },
            depthTest: { enabled: true },
            depthMask: true,
            colorMask: {
                red: true,
                green: true,
                blue: true,
                alpha: true
            }
        });
    }

    /* 顶点着色器生成 */
    _getVertexShader() {
        return new Cesium.ShaderSource({
            sources: [`
                in vec3 position;
                in vec2 st;
              
                out vec3 vo;
                out vec3 vd;
                out vec2 v_st;
                
                void main() {    
                    vo = czm_encodedCameraPositionMCHigh + czm_encodedCameraPositionMCLow;
                    vd = position - vo;
                    v_st = st;
                    gl_Position = czm_modelViewProjection * vec4(position,1.0);
                }`
            ]
        });
    }
}

/**
 * @description 多缓冲区计算
 */
const Command = `
// cesium for fluid by mind3d , fluid demo from https://www.shadertoy.com/view/7tSSDD 
const int textureSize = 1024;
// Render
const vec3 backgroundColor = vec3(0.2);
// Terrain
const float transitionTime = 5.0;
const float transitionPercent = 0.3;
const int octaves = 7;
// Water simulation
// const float attenuation = 0.995;
// const float strenght = 0.25;
// const float minTotalFlow = 0.0001;
uniform vec4 fluidParam;
uniform vec4 customParam;
uniform float waterSize;

mat2 rot(in float ang) 
{
   return mat2(
			cos(ang), -sin(ang),
			sin(ang),  cos(ang));
}

// hash from Dave_Hoskins https://www.shadertoy.com/view/4djSRW
float hash12(vec2 p)
{
	vec3 p3  = fract(vec3(p.xyx) * .1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
}

float hash13(vec3 p3)
{
	p3  = fract(p3 * .1031);
    p3 += dot(p3, p3.zyx + 31.32);
    return fract((p3.x + p3.y) * p3.z);
}

// Box intersection by IQ https://iquilezles.org/articles/boxfunctions

vec2 boxIntersection( in vec3 ro, in vec3 rd, in vec3 rad, out vec3 oN ) 
{
    vec3 m = 1.0 / rd;
    vec3 n = m * ro;
    vec3 k = abs(m) * rad;
    vec3 t1 = -n - k;
    vec3 t2 = -n + k;

    float tN = max( max( t1.x, t1.y ), t1.z );
    float tF = min( min( t2.x, t2.y ), t2.z );
	
    if( tN > tF || tF < 0.0) return vec2(-1.0); // no intersection
    
    oN = -sign(rd)*step(t1.yzx, t1.xyz) * step(t1.zxy, t1.xyz);

    return vec2( tN, tF );
}

vec2 hitBox(vec3 orig, vec3 dir) {
    const vec3 box_min = vec3(-0.5);
    const vec3 box_max = vec3(0.5);
    vec3 inv_dir = 1.0 / dir;
    vec3 tmin_tmp = (box_min - orig) * inv_dir;
    vec3 tmax_tmp = (box_max - orig) * inv_dir;
    vec3 tmin = min(tmin_tmp, tmax_tmp);
    vec3 tmax = max(tmin_tmp, tmax_tmp);
    float t0 = max(tmin.x, max(tmin.y, tmin.z));
    float t1 = min(tmax.x, min(tmax.y, tmax.z));
    return vec2(t0, t1);
}

// Fog by IQ https://iquilezles.org/articles/fog

vec3 applyFog( in vec3  rgb, vec3 fogColor, in float distance)
{
    float fogAmount = exp( -distance );
    return mix( fogColor, rgb, fogAmount );
}
`;

// 计算地形和更新水位的一个pass
const BufferA = `
// compute Terrain and update water level 1st pass
uniform sampler2D iChannel0;
uniform sampler2D iChannel1;
uniform sampler2D heightMap;
uniform float     iTime;
uniform int     iFrame;
uniform vec4     simParam;     // x 水深, y 降雨, z 蒸发(半步增量), 均归一化到盒高
uniform vec4     sourceParam;  // xy 水源uv, z 半径, w 流量(半步增量), 均归一化
uniform float     minHeight;
uniform float     maxHeight;
float boxNoise( in vec2 p, in float z )
{
    vec2 fl = floor(p);
    vec2 fr = fract(p);
    fr = smoothstep(0.0, 1.0, fr);    
    float res = mix(mix( hash13(vec3(fl, z)),             hash13(vec3(fl + vec2(1,0), z)),fr.x),
                    mix( hash13(vec3(fl + vec2(0,1), z)), hash13(vec3(fl + vec2(1,1), z)),fr.x),fr.y);
    return res;
}

float Terrain( in vec2 p, in float z, in int octaveNum)
{
	float a = 1.0;
	float f = .0;
	for (int i = 0; i < octaveNum; i++)
	{
		f += a * boxNoise(p, z);
		a *= 0.45;
		p = 2.0 * rot(radians(41.0)) * p;
	}
	return f;
}

vec2 readHeight(ivec2 p)
{
	p = clamp(p, ivec2(0), ivec2(textureSize - 1));
	return texelFetch(iChannel0, p, 0).xy;
} 

vec4 readOutFlow(ivec2 p)
{
	if(p.x < 0 || p.y < 0 || p.x >= textureSize || p.y >= textureSize)
		return vec4(0);
	return texelFetch(iChannel1, p, 0);
} 
void main( )
{
    // Outside ?
    if( max(gl_FragCoord.x, gl_FragCoord.y) > float(textureSize) )
        discard;
           
    // Terrain
    vec2 uv = gl_FragCoord.xy / float(textureSize);

    float terrainElevation = texture(heightMap, uv).r;
    terrainElevation = clamp((terrainElevation - minHeight) / (maxHeight - minHeight), 0.0, 1.0);

    // Water
    // 步号为 0 时按水位初始化：水面高程 = 盒底 + 水深，低于水面的格子水深 = 水位 - 地形，其余为 0；
    // 之后由上一步水深与流入流出更新，并叠加降雨、蒸发与水源
    float waterDept = max(simParam.x - terrainElevation, 0.0);
    if(iFrame != 0)
    {
        ivec2 p = ivec2(gl_FragCoord.xy);
        vec2 height = readHeight(p);
        vec4 OutFlow = texelFetch(iChannel1, p, 0);
        float totalOutFlow = OutFlow.x + OutFlow.y + OutFlow.z + OutFlow.w;
        float totalInFlow = 0.0;
        totalInFlow += readOutFlow(p  + ivec2( 1,  0)).z;
        totalInFlow += readOutFlow(p  + ivec2( 0,  1)).w;
        totalInFlow += readOutFlow(p  + ivec2(-1,  0)).x;
        totalInFlow += readOutFlow(p  + ivec2( 0, -1)).y;
        waterDept = height.y - totalOutFlow + totalInFlow;
        waterDept += simParam.y - simParam.z;
        waterDept += sourceParam.w * (1.0 - smoothstep(0.0, sourceParam.z, length(uv - sourceParam.xy)));
        waterDept = max(waterDept, 0.0);
    }
    out_FragColor = vec4(terrainElevation, waterDept, 0, 1);
}
`;

// 更新流出量的pass
const BufferB = `
// Update Outflow 1st pass
uniform sampler2D iChannel0;
uniform sampler2D iChannel1;
uniform float     iTime;
uniform int     iFrame;
vec2 readHeight(ivec2 p)
{
	p = clamp(p, ivec2(0), ivec2(textureSize - 1));
	return texelFetch(iChannel0, p, 0).xy;
} 

float computeOutFlowDir(vec2 centerHeight, ivec2 pos)
{
	vec2 dirHeight = readHeight(pos);
	return max(0.0f, (centerHeight.x + centerHeight.y) - (dirHeight.x + dirHeight.y));
}

void main()
{
    ivec2 p = ivec2(gl_FragCoord.xy);
    // Init to zero at frame 0
    if(iFrame == 0)
    {
        out_FragColor = vec4(0);
        return;
    }    
    
    // Outside ?
    if( max(p.x, p.y) > textureSize )
        discard;
        
    
   	vec4 oOutFlow = texelFetch(iChannel1, p, 0);
	vec2 height = readHeight(p);
	vec4 nOutFlow;        
	nOutFlow.x = computeOutFlowDir(height, p + ivec2( 1,  0));
	nOutFlow.y = computeOutFlowDir(height, p + ivec2( 0,  1));
	nOutFlow.z = computeOutFlowDir(height, p + ivec2(-1,  0));
	nOutFlow.w = computeOutFlowDir(height, p + ivec2( 0, -1));
	nOutFlow = fluidParam.x * oOutFlow + fluidParam.y * nOutFlow;
	float totalFlow = nOutFlow.x + nOutFlow.y + nOutFlow.z + nOutFlow.w;
	if(totalFlow > fluidParam.z)
	{
		if(height.y < totalFlow)
		{
			nOutFlow = nOutFlow * (height.y / totalFlow);
		}
	}
	else
	{
		nOutFlow = vec4(0);
	}


    out_FragColor = nOutFlow;
}
`;

// 水位计算的第二个pass
const BufferC = `
// water level 2nd pass
uniform sampler2D iChannel0;
uniform sampler2D iChannel1;
uniform float     iTime;
uniform int     iFrame;
uniform vec4     simParam;     // x 水深, y 降雨, z 蒸发(半步增量), 均归一化到盒高
uniform vec4     sourceParam;  // xy 水源uv, z 半径, w 流量(半步增量), 均归一化
vec2 readHeight(ivec2 p)
{
    p = clamp(p, ivec2(0), ivec2(textureSize - 1));
    return texelFetch(iChannel0, p, 0).xy;
} 

vec4 readOutFlow(ivec2 p)
{
	if(p.x < 0 || p.y < 0 || p.x >= textureSize || p.y >= textureSize)
		return vec4(0);
	return texelFetch(iChannel1, p, 0);
} 

void main( )
{
    // Outside ?
    if( max(gl_FragCoord.x, gl_FragCoord.y) > float(textureSize) )
        discard;
           
    // Water
    ivec2 p = ivec2(gl_FragCoord.xy);
    vec2 height = readHeight(p);
    vec4 OutFlow = texelFetch(iChannel1, p, 0);
    float totalOutFlow = OutFlow.x + OutFlow.y + OutFlow.z + OutFlow.w;
    float totalInFlow = 0.0;
    totalInFlow += readOutFlow(p  + ivec2( 1,  0)).z;
    totalInFlow += readOutFlow(p  + ivec2( 0,  1)).w;
    totalInFlow += readOutFlow(p  + ivec2(-1,  0)).x;
    totalInFlow += readOutFlow(p  + ivec2( 0, -1)).y;
    vec2 uv = gl_FragCoord.xy / float(textureSize);
    float waterDept = height.y - totalOutFlow + totalInFlow;
    // 步号为 0 时只做初始化，否则叠加降雨、蒸发与水源
    if(iFrame != 0)
    {
        waterDept += simParam.y - simParam.z;
        waterDept += sourceParam.w * (1.0 - smoothstep(0.0, sourceParam.z, length(uv - sourceParam.xy)));
        waterDept = max(waterDept, 0.0);
    }

    out_FragColor = vec4(height.x, waterDept, 0, 1);
}
`;

// 更新流出量的 第二个pass
const BufferD = `
// Update Outflow 2nd pass
uniform sampler2D iChannel0;
uniform sampler2D iChannel1;
uniform float     iTime;
uniform int     iFrame;
vec2 readHeight(ivec2 p)
{
	p = clamp(p, ivec2(0), ivec2(textureSize - 1));
	return texelFetch(iChannel0, p, 0).xy;
} 

float computeOutFlowDir(vec2 centerHeight, ivec2 pos)
{
	vec2 dirHeight = readHeight(pos);
	return max(0.0f, (centerHeight.x + centerHeight.y) - (dirHeight.x + dirHeight.y));
}

void main( )
{
    ivec2 p = ivec2(gl_FragCoord.xy);
    
    // Outside ?
    if( max(p.x, p.y) > textureSize )
        discard;
        
    
   	vec4 oOutFlow = texelFetch(iChannel1, p, 0);
	vec2 height = readHeight(p);
	vec4 nOutFlow;        
	nOutFlow.x = computeOutFlowDir(height, p + ivec2( 1,  0));
	nOutFlow.y = computeOutFlowDir(height, p + ivec2( 0,  1));
	nOutFlow.z = computeOutFlowDir(height, p + ivec2(-1,  0));
	nOutFlow.w = computeOutFlowDir(height, p + ivec2( 0, -1));
	nOutFlow = fluidParam.x * oOutFlow + fluidParam.y * nOutFlow;
	float totalFlow = nOutFlow.x + nOutFlow.y + nOutFlow.z + nOutFlow.w;
	if(totalFlow > fluidParam.z)
	{
		if(height.y < totalFlow)
		{
			nOutFlow = nOutFlow * (height.y / totalFlow);
		}
	}
	else
	{
		nOutFlow = vec4(0);
	}


    out_FragColor = nOutFlow;
}
`;
// 水体渲染：盒体内光线步进求水面，按水深做吸收/散射，叠加波纹法线、天空反射、太阳高光与岸线泡沫
const renderShaderSource = `
// Created by David Gallardo - xjorma/2021
// License Creative Commons Attribution-NonCommercial-ShareAlike 3.0
uniform sampler2D iChannel0;     // 模拟结果 (地形, 水面高程)，归一化
uniform sampler2D colorTexture;  // 场景颜色，MSAA 时为上一帧 resolve 结果
uniform vec2     iResolution;
uniform float     iTime;
uniform float     u_heightScale;   // 归一化高度 1 对应的米
uniform float     u_lengthScale;   // 归一化水平长度 1 对应的米
uniform vec4     u_water;          // 浑浊度, 泡沫强度, 泡沫宽度(m), 折射扭曲
uniform vec3     u_waterColor;     // 水体颜色(线性)
uniform vec4     u_wave;           // 波纹强度, 波纹尺度(m), 流动速度, 风向(rad)
uniform vec3     u_skyColor;       // 天空颜色(线性)
uniform vec3     u_horizonColor;   // 地平线颜色(线性)
uniform vec3     u_sunColor;       // 太阳颜色(线性)
uniform vec4     u_reflect;        // 反射强度, 高光强度, 高光锐度
in vec3 vo;
in vec3 vd;
in vec2 v_st;
const vec3 boxSize = vec3(0.5);
const vec3 foamColor = vec3(0.85, 0.90, 0.90);
const float minDepth = 0.02;   // 小于此水深(米)视为无水

// (地形, 水面) 高程，单位为盒高
vec2 getHeight(in vec3 p)
{
    p = (p + 1.0) - 0.5;
    vec2 p2 = p.xz * vec2(float(textureSize)) / iResolution.xy;
    p2 = min(p2, vec2(float(textureSize) - 0.5) / iResolution.xy);
    vec2 h = texture(iChannel0, p2).xy;
    h.y += h.x;
    return h - boxSize.z;
}

vec3 getNormal(in vec3 p, int comp)
{
    float d = 2.0 / float(textureSize);
    float hMid = getHeight(p)[comp];
    float hRight = getHeight(p + vec3(d, 0, 0))[comp];
    float hTop = getHeight(p + vec3(0, 0, d))[comp];
    return normalize(cross(vec3(0, hTop - hMid, d), vec3(d, hRight - hMid, 0)));
}

// value noise 及其解析导数 by IQ https://iquilezles.org/articles/morenoise
vec3 noised(in vec2 p)
{
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    vec2 du = 6.0 * f * (1.0 - f);
    float a = hash12(i);
    float b = hash12(i + vec2(1.0, 0.0));
    float c = hash12(i + vec2(0.0, 1.0));
    float d = hash12(i + vec2(1.0, 1.0));
    float k1 = b - a;
    float k2 = c - a;
    float k3 = a - b - c + d;
    return vec3(a + k1 * u.x + k2 * u.y + k3 * u.x * u.y,
                du.x * (k1 + k3 * u.y),
                du.y * (k2 + k3 * u.x));
}

// 两层沿风向滚动的波纹坡度(米/米)，xz 为水平世界坐标(米)
vec2 rippleSlope(in vec2 xz)
{
    vec2 dir = vec2(cos(u_wave.w), sin(u_wave.w));
    mat2 toDir = mat2(dir.x, dir.y, -dir.y, dir.x);
    float s = max(u_wave.y, 0.001);
    vec3 n1 = noised((toDir * xz) / s + iTime * u_wave.z * 0.8);
    vec3 n2 = noised((toDir * xz) / (s * 0.37) - iTime * u_wave.z * 1.3);
    // 导数相对旋转后的坐标，需转回；1/s 来自链式法则
    return transpose(toDir) * (n1.yz / s + 0.5 * n2.yz / (s * 0.37));
}

// 把波纹坡度叠加到水面法线上，世界坡度乘 (边长/盒高) 得到模型空间坡度；
// 一个像素覆盖的地表超过波纹尺度的 1/7 时淡出波纹，避免远处闪烁成噪点
vec3 rippleNormal(in vec2 xz, in vec3 baseNormal, out float fade)
{
    float footprint = max(max(fwidth(xz.x), fwidth(xz.y)), 1e-4);
    fade = clamp(u_wave.y / 7.0 / footprint, 0.0, 1.0);
    vec2 slope = rippleSlope(xz) * (u_wave.x * fade * u_lengthScale / u_heightScale);
    return normalize(vec3(baseNormal.x - slope.x, baseNormal.y, baseNormal.z - slope.y));
}

// 模型空间的水平与垂直缩放不同(边长 ≠ 盒高)，角度是失真的，
// 需换算回世界(东、天、北)空间后再做光照：方向向量乘缩放，法线按逆转置除以缩放
vec3 toWorldDir(in vec3 v)
{
    return normalize(vec3(v.x * u_lengthScale, v.y * u_heightScale, -v.z * u_lengthScale));
}

vec3 toWorldNormal(in vec3 n)
{
    return normalize(vec3(n.x / u_lengthScale, n.y / u_heightScale, -n.z / u_lengthScale));
}

vec3 Render(in vec3 ro, in vec3 rd)
{
    vec3 n;
    vec2 ret = boxIntersection(ro, rd, boxSize, n);
    if (ret.x < 0.0)
    {
        // 未命中盒体
        if (ret.y < 0.0) discard;
        // 相机在盒体内，从相机处开始步进
        ret.x = 0.0;
    }
    vec3 pi = ro + rd * ret.x;
    bool fromTop = n.y > 0.5;

    // 找地形：按垂直间隙和视线俯角估算步长
    float tt = ret.x;
    if (pi.y >= getHeight(pi).x)
    {
        for (int i = 0; i < 80; i++)
        {
            vec3 p = ro + rd * tt;
            float h = p.y - getHeight(p).x;
            if (h < 0.0002 || tt > ret.y) break;
            tt += h * 0.9 / max(-rd.y, 0.2);
        }
    }

    // 找水面
    float wt = ret.x;
    vec3 waterNormal;
    vec2 hs = getHeight(pi);
    if (pi.y < hs.y)
    {
        // 入射点已在水面以下：侧面入射不绘制，水面高于盒顶时以顶面作为水面
        if (!fromTop) discard;
        waterNormal = vec3(0.0, 1.0, 0.0);
    }
    else
    {
        for (int i = 0; i < 80; i++)
        {
            vec3 p = ro + rd * wt;
            float h = p.y - getHeight(p).y;
            if (h < 0.0002 || wt > min(tt, ret.y)) break;
            wt += h * 0.9 / max(-rd.y, 0.2);
        }
        if (wt > ret.y) discard;
        waterNormal = getNormal(ro + rd * wt, 1);
    }

    vec3 pHit = ro + rd * wt;
    vec2 sim = getHeight(pHit);
    float depthM = (sim.y - sim.x) * u_heightScale;       // 该处水深(米)
    float pathM = (min(tt, ret.y) - wt) * u_heightScale;   // 视线在水中的行程(米)
    // 地形先于水面被命中或水深过小：无水，显示地形
    if (pathM <= 0.0 || depthM < minDepth) discard;

    vec2 xzM = pHit.xz * u_lengthScale;
    float detailFade;
    vec3 N = toWorldNormal(rippleNormal(xzM, waterNormal, detailFade));
    vec3 V = toWorldDir(-rd);
    float NdotV = clamp(dot(N, V), 0.0, 1.0);

    // 折射：按法线偏移屏幕uv取场景色，再按水中行程做吸收与散射
    vec2 suv = gl_FragCoord.xy / czm_viewport.zw;
    vec2 ruv = suv + N.xz * u_water.w * clamp(pathM / 5.0, 0.0, 1.0);
    vec3 scene = texture(colorTexture, clamp(ruv, vec2(0.001), vec2(0.999))).rgb;
    vec3 absorb = pow(vec3(1.0) - u_waterColor, vec3(8.0)) * u_water.x;   // 红光先被吸收
    vec3 scatter = vec3(0.25) * u_water.x;
    vec3 transmit = exp(-(absorb + scatter) * pathM);
    vec3 color = scene * transmit + u_waterColor * (1.0 - transmit);

    // 菲涅耳与天空反射
    vec3 R = reflect(-V, N);
    float fresnel = 0.02 + 0.98 * pow(1.0 - NdotV, 5.0);
    vec3 sky = mix(u_horizonColor, u_skyColor, pow(clamp(R.y, 0.0, 1.0), 0.5));
    color = mix(color, sky, clamp(fresnel * u_reflect.x, 0.0, 1.0));

    // 太阳高光：波纹在像素尺度以下时淡出，避免闪成噪点；另加沿太阳镜像方向的一条窄耀斑带
    vec3 L = toWorldDir((czm_inverseModelView * vec4(czm_sunDirectionEC, 0.0)).xyz);
    vec3 H = normalize(L + V);
    float spec = pow(max(dot(N, H), 0.0), u_reflect.z) * (u_reflect.z + 8.0) / 25.0 * detailFade;
    float sunPath = dot(R, L);
    float glow = pow(max(sunPath, 0.0), 256.0) * 1.5 + pow(max(sunPath, 0.0), 32.0) * 0.15;
    color += u_sunColor * u_reflect.y * (spec + glow);

    // 岸线泡沫：水浅且附近(±3格)有明显更深的水体时才算水边，按噪声混入泡沫白；坡面薄水膜不算
    float shore = 1.0 - smoothstep(0.0, max(u_water.z, 0.01), depthM);
    float foam = u_water.y * shore;
    if (foam > 0.0)
    {
        float r = 3.0 / float(textureSize);
        float nearDepth = 0.0;
        vec2 s;
        s = getHeight(pHit + vec3(r, 0.0, 0.0)); nearDepth = max(nearDepth, s.y - s.x);
        s = getHeight(pHit - vec3(r, 0.0, 0.0)); nearDepth = max(nearDepth, s.y - s.x);
        s = getHeight(pHit + vec3(0.0, 0.0, r)); nearDepth = max(nearDepth, s.y - s.x);
        s = getHeight(pHit - vec3(0.0, 0.0, r)); nearDepth = max(nearDepth, s.y - s.x);
        foam *= smoothstep(2.0, 4.0, nearDepth * u_heightScale / max(depthM, 0.05));
        float foamNoise = noised(xzM / max(u_wave.y * 8.0, 4.0) + iTime * u_wave.z * 0.3).x;
        foam *= mix(0.5, 0.55 + 0.9 * foamNoise, detailFade);
    }
    color = mix(color, foamColor, clamp(foam, 0.0, 1.0));

    // 厘米级的薄水膜几乎不可见(只是湿地面)，按水深过渡为成片水体
    float body = smoothstep(0.02, 0.3, depthM);
    return mix(scene, color, body);
}


void main()
{
    out_FragColor = vec4(Render(vo, normalize(vd)), 1.0);
}
`;
/**
 * @description 自定义DC
 */
class CustomPrimitive {
    constructor(options) {
        this.commandType = options.commandType;

        this.geometry = options.geometry;
        this.attributeLocations = options.attributeLocations;
        this.primitiveType = options.primitiveType;

        this.uniformMap = options.uniformMap;

        this.vertexShaderSource = options.vertexShaderSource;
        this.fragmentShaderSource = options.fragmentShaderSource;

        this.rawRenderState = options.rawRenderState;
        this.framebuffer = options.framebuffer;
        this.isPostRender = options.isPostRender;

        this.autoClear = Cesium.defaultValue(options.autoClear, false);
        this.preExecute = options.preExecute;

        this.modelMatrix = Cesium.defaultValue(options.modelMatrix, Cesium.Matrix4.IDENTITY);
        this.show = true;
        this.commandToExecute = undefined;
        this.clearCommand = undefined;
        if (this.autoClear) {
            this.clearCommand = new Cesium.ClearCommand({
                color: new Cesium.Color(0.0, 0.0, 0.0, 0.0),
                depth: 1.0,
                framebuffer: this.framebuffer,
                pass: Cesium.Pass.OPAQUE
            });
        }
    }

    createCommand(context) {
        switch (this.commandType) {
            case 'Draw': {
                let vertexArray = Cesium.VertexArray.fromGeometry({
                    context: context,
                    geometry: this.geometry,
                    attributeLocations: this.attributeLocations,
                    bufferUsage: Cesium.BufferUsage.STATIC_DRAW,
                });

                let shaderProgram = Cesium.ShaderProgram.fromCache({
                    context: context,
                    attributeLocations: this.attributeLocations,
                    vertexShaderSource: this.vertexShaderSource,
                    fragmentShaderSource: this.fragmentShaderSource
                });

                let renderState = Cesium.RenderState.fromCache(this.rawRenderState);
                return new Cesium.DrawCommand({
                    owner: this,
                    vertexArray: vertexArray,
                    primitiveType: this.primitiveType,
                    uniformMap: this.uniformMap,
                    modelMatrix: this.modelMatrix,
                    shaderProgram: shaderProgram,
                    framebuffer: this.framebuffer,
                    renderState: renderState,
                    pass: Cesium.Pass.OPAQUE
                });
            }
        }
    }

    setGeometry(context, geometry) {
        this.geometry = geometry;
        let vertexArray = Cesium.VertexArray.fromGeometry({
            context: context,
            geometry: this.geometry,
            attributeLocations: this.attributeLocations,
            bufferUsage: Cesium.BufferUsage.STATIC_DRAW,
        });
        this.commandToExecute.vertexArray = vertexArray;
    }

    update(frameState) {
        if (!this.show) {
            return;
        }

        if (!Cesium.defined(this.commandToExecute)) {
            this.commandToExecute = this.createCommand(frameState.context);
            this.commandToExecute.isPostRender = this.isPostRender;
        }

        if (Cesium.defined(this.preExecute)) {
            this.preExecute(this);
        }

        if (Cesium.defined(this.clearCommand)) {
            frameState.commandList.push(this.clearCommand);
        }
        frameState.commandList.push(this.commandToExecute);
    }

    isDestroyed() {
        return false;
    }

    destroy() {
        if (Cesium.defined(this.commandToExecute)) {
            this.commandToExecute.shaderProgram = this.commandToExecute.shaderProgram && this.commandToExecute.shaderProgram.destroy();
        }
        return Cesium.destroyObject(this);
    }
}

/**
 * @description 模拟通道：按模拟速度把 A→B→C→D 四个计算命令依次提交，每帧可执行多步
 */
class SimulationPrimitive {
    constructor(owner, passes) {
        this.owner = owner;
        this.show = true;
        this.passes = passes;
        this.commands = undefined;
    }

    update(frameState) {
        if (!this.show) {
            return;
        }

        if (!Cesium.defined(this.commands)) {
            const simUniforms = this.owner._getSimUniforms();
            this.commands = this.passes.map(pass => new Cesium.ComputeCommand({
                owner: this,
                fragmentShaderSource: new Cesium.ShaderSource({
                    sources: [Command, pass.shaderSource]
                }),
                uniformMap: {
                    ...simUniforms,
                    iChannel0: () => pass.inputs[0],
                    iChannel1: () => pass.inputs[1]
                },
                outputTexture: pass.output,
                preExecute: pass.onStepStart,
                persists: true
            }));
        }

        const steps = this.owner._stepsPerFrame();
        for (let i = 0; i < steps; i++) {
            this.commands.forEach(command => frameState.commandList.push(command));
        }
    }

    isDestroyed() {
        return false;
    }

    destroy() {
        return Cesium.destroyObject(this);
    }
}

/**
 * @description 渲染工具类
 */
class RenderUtil {
    constructor() { }

    static loadText(filePath) {
        let request = new XMLHttpRequest();
        request.open('GET', filePath, false);
        request.send();
        return request.responseText;
    }

    static createTexture(options) {
        if (Cesium.defined(options.arrayBufferView)) {
            // typed array needs to be passed as source option, this is required by Cesium.Texture
            let source = {};
            source.arrayBufferView = options.arrayBufferView;
            options.source = source;
            options.flipY = false;
        }

        let texture = new Cesium.Texture(options);
        return texture;
    }

    // 用全屏四边形把 fragmentShaderSource 的结果画到 outputTexture
    static runFullscreenPass(context, fragmentShaderSource, outputTexture, uniformMap) {
        const framebuffer = this.createFramebuffer(context, outputTexture);
        context.createViewportQuadCommand(fragmentShaderSource, {
            uniformMap: uniformMap,
            owner: this,
            framebuffer: framebuffer,
            renderState: Cesium.RenderState.fromCache({
                viewport: new Cesium.BoundingRectangle(0, 0, outputTexture.width, outputTexture.height)
            })
        }).execute(context);
        framebuffer.destroy();
    }

    static createDepthFramebuffer(context, width, height) {
        return new Cesium.Framebuffer({
            context: context,
            colorTextures: [
                this.createTexture({
                    context: context,
                    width: width,
                    height: height,
                    flipY: false,
                    pixelFormat: Cesium.PixelFormat.RGBA,
                    pixelDatatype: Cesium.PixelDatatype.FLOAT,
                    arrayBufferView: new Float32Array(width * height * 4)
                })],
            depthRenderbuffer: new Cesium.Renderbuffer({
                context: context,
                width: width,
                height: height,
                format: Cesium.RenderbufferFormat.DEPTH_COMPONENT16
            }),
        })
    }

    // 仅作拷贝/绘制目标，销毁时不销毁传入的颜色纹理
    static createFramebuffer(context, colorTexture, depthTexture) {
        let framebuffer = new Cesium.Framebuffer({
            context: context,
            colorTextures: [colorTexture],
            depthTexture: depthTexture,
            destroyAttachments: false
        });
        return framebuffer;
    }

    static createRawRenderState(options) {
        let translucent = true;
        let closed = false;
        let existing = {
            viewport: options.viewport,
            depthTest: options.depthTest,
            depthMask: options.depthMask,
            blending: options.blending
        };

        let rawRenderState = Cesium.Appearance.getDefaultRenderState(translucent, closed, existing);
        return rawRenderState;
    }
}

/**
 * 生成矩阵
 * @param {*} position
 * @param {*} rotation
 * @param {*} scale
 * @returns
 */
const generateModelMatrix = (position = [0, 0, 0], rotation = [0, 0, 0], scale = [1, 1, 1]) => {
    const rotationX = Cesium.Matrix4.fromRotationTranslation(
        Cesium.Matrix3.fromRotationX(Cesium.Math.toRadians(rotation[0])));

    const rotationY = Cesium.Matrix4.fromRotationTranslation(
        Cesium.Matrix3.fromRotationY(Cesium.Math.toRadians(rotation[1])));

    const rotationZ = Cesium.Matrix4.fromRotationTranslation(
        Cesium.Matrix3.fromRotationZ(Cesium.Math.toRadians(rotation[2])));
    if (!(position instanceof Cesium.Cartesian3)) {
        position = Cesium.Cartesian3.fromDegrees(...position)
    }
    const enuMatrix = Cesium.Transforms.eastNorthUpToFixedFrame(position);
    Cesium.Matrix4.multiply(enuMatrix, rotationX, enuMatrix);
    Cesium.Matrix4.multiply(enuMatrix, rotationY, enuMatrix);
    Cesium.Matrix4.multiply(enuMatrix, rotationZ, enuMatrix);
    const scaleMatrix = Cesium.Matrix4.fromScale(new Cesium.Cartesian3(...scale));
    const modelMatrix = Cesium.Matrix4.multiply(enuMatrix, scaleMatrix, new Cesium.Matrix4());

    return modelMatrix;
}

// 基础shader雾效果
const atmosphereFs = `
        precision highp float;
        uniform sampler2D colorTexture;
        uniform sampler2D depthTexture;
        uniform vec4 customParam;
        in vec2 v_textureCoordinates;
        const float PI = 3.14159265359;
        const float TWO_PI = PI * 2.0;
        const float FOUR_PI = PI * 4.0;
        const vec3 betaR = vec3(5.5e-6, 13.0e-6, 22.4e-6); 
        const vec3 betaM = vec3(21e-6);
        const float hR = 10e3;
        const float hM = 3.8e3;
        const int num_samples = 16;
        const int num_samples_light = 4;
        #ifdef GL_ES
            #define _in(T) const in T
            #define _inout(T) inout T
            #define _out(T) out T
            #define _begin(type) type (
            #define _end )
            #define mul(a, b) (a) * (b)
        #endif
        struct ray_t {
            vec3 origin;
            vec3 direction;
        };
        struct sphere_t {
            vec3 origin;
            float radius;
            int material;
        };
        struct plane_t {
            vec3 direction;
            float distance;
            int material;
        };
        plane_t plane;
        mat3 rotate_around_x(_in(float) angle_degrees) {
            float angle = radians(angle_degrees);
            float _sin = sin(angle);
            float _cos = cos(angle);
            return mat3(1, 0, 0, 0, _cos, -_sin, 0, _sin, _cos);
        }
        bool isect_sphere(_in(ray_t) ray, _in(sphere_t) sphere, _inout(float) t0, _inout(float) t1) {
            vec3 rc = sphere.origin - ray.origin;
            float radius2 = sphere.radius * sphere.radius;
            float tca = dot(rc, ray.direction);
            float d2 = dot(rc, rc) - tca * tca;
            if (d2 > radius2) return false;
            float thc = sqrt(radius2 - d2);
            t0 = tca - thc;
            t1 = tca + thc;
            return true;
        }
        float rayleigh_phase_func(float mu) {
            return
            3. * (1. + mu*mu)
            / 
            (16. * PI);
        }
        const float g = 0.76;
        float henyey_greenstein_phase_func(float mu) {
            return
            (1. - g*g)
            / 
            ((4. * PI) * pow(1. + g*g - 2.*g*mu, 1.5));
        }
        const float k = 1.55*g - 0.55 * (g*g*g);
        float schlick_phase_func(float mu) {
            return
            (1. - k*k)
            / 
            (4. * PI * (1. + k*mu) * (1. + k*mu));
        }
        const sphere_t atmosphere = _begin(sphere_t)
        vec3(0, 0, 0), 6420e3, 0
        _end;
        bool get_sun_light(
        _in(ray_t) ray, _inout(float) optical_depthR, _inout(float) optical_depthM
        ) {
            float t0, t1;
            isect_sphere(ray, atmosphere, t0, t1);
            float march_pos = 0.;
            float march_step = t1 / float(num_samples_light);
            for (int i = 0; i < num_samples_light; i++) {
                vec3 s = ray.origin +
                ray.direction * (march_pos + 0.5 * march_step);
                float height = length(s) - 6360e3;
                if (height < 0.)
                return false;
                optical_depthR += exp(-height / hR) * march_step;
                optical_depthM += exp(-height / hM) * march_step;
                march_pos += march_step;
            }
            return true;
        }
        // 基于屏幕空间的Ray Marching球面近似大气散射
        vec4 get_incident_light(_in(ray_t) ray) {
            vec3 dir = ray.direction;
            vec3 start = ray.origin;
            float a = dot( dir, dir);
            float b = 2.0 * dot(dir, start);
            float radius2 = atmosphere.radius * atmosphere.radius;
            float c = dot(start, start) - radius2;
            float d = (b * b) - 4.0 * a * c;
            if (d < 0.0) return vec4(0.0);
            float squaredD = sqrt(d);
            vec2 ray_length = vec2(
            max((-b - squaredD) / (2.0 * a), 0.0), min((-b + squaredD) / (2.0 * a), plane.distance)
            );
            if (ray_length.x > ray_length.y) return vec4(0.0);
            float march_step = (ray_length.y - ray_length.x) / float(num_samples);
            float mu = dot(ray.direction, normalize(czm_sunPositionWC));
            float phaseR = rayleigh_phase_func(mu);
            float phaseM = 
            #if 1
                henyey_greenstein_phase_func(mu);
            #else
                schlick_phase_func(mu);
            #endif
            
            float optical_depthR = 0.;
            float optical_depthM = 0.;
            vec3 sumR = vec3(0);
            vec3 sumM = vec3(0);
            float march_pos = 0.;
            for (int i = 0; i < num_samples; i++) {
                vec3 s = ray.origin +
                ray.direction * (march_pos + 0.5 * march_step);
                float height = length(s) - 6360e3;
                float hr = exp(-height / hR) * march_step;
                float hm = exp(-height / hM) * march_step;
                optical_depthR += hr;
                optical_depthM += hm;
                ray_t light_ray = _begin(ray_t)
                s, normalize(czm_sunPositionWC)
                _end;
                float optical_depth_lightR = 0.;
                float optical_depth_lightM = 0.;
                bool overground = get_sun_light(
                    light_ray,
                    optical_depth_lightR,
                    optical_depth_lightM);

                if (overground) {
                    vec3 tau =
                        betaR * (optical_depthR + optical_depth_lightR) +
                        betaM * 1.1 * (optical_depthM + optical_depth_lightM);
                    vec3 attenuation = exp(-tau);

                    sumR += hr * attenuation;
                    sumM += hm * attenuation;
                }

                march_pos += march_step;
            }
            float attenuation = length(exp(-((betaM * optical_depthM)
            + (betaR * optical_depthR)) * 4.));
            return vec4(
            23. *
            (sumR * phaseR * betaR +
            sumM * phaseM * betaM), 1.0-attenuation);
        }
        
        void main() {
            vec4 rawColor = texture(colorTexture, v_textureCoordinates);
            float depth = czm_unpackDepth(texture(depthTexture, v_textureCoordinates));
            vec4 positionEC = czm_windowToEyeCoordinates(gl_FragCoord.xy, depth);
            vec4 positionWC = czm_inverseView * positionEC;
            positionWC.xyz = positionWC.xyz / positionWC.w;
            vec3 lVector = positionWC.xyz - czm_viewerPositionWC;
            ray_t ray;
            ray.origin = czm_viewerPositionWC;
            ray.direction =  normalize(lVector);
            plane.distance = length(lVector);
            vec4 atmosphereColor = get_incident_light(ray);
            rawColor = atmosphereColor + rawColor * (1.0 - atmosphereColor.a);
            rawColor = vec4(1.0 - exp(-2.2 * rawColor));
            out_FragColor = rawColor;
        }      
    `;

/**
 * 基础大气雾
 * @returns
 */
function createSkyEffect() {
    return new Cesium.PostProcessStage({
        fragmentShader: atmosphereFs,
    });
}
