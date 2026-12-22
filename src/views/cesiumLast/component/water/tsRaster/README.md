# tsRaster：Cesium 时序栅格（泄洪溃坝模拟）技术路线

页面入口：`#/cesiumLast/Water/tsRaster`，菜单 **water → tsRaster**。右上角 **Controls → 数据源** 可在 5 个数据源之间切换，每次只显示一个数据源、一种色带。底部时间轴拖动或播放时，地图上的色斑（以及流场箭头）随时间连续变化，**切换时刻不需要重新下载或重投影瓦片**。

这个示例解决的是**如何把模型输出的时序栅格贴到三维地球上并按时间播放**。它不在浏览器里求解水动力或污染扩散：每一帧的栅格都是现成文件，浏览器做的是重投影切片、缓存、双帧插值和色带映射。

它是 ArcGIS 版 `src/views/arcgis/component/main/tsRaster` 的 Cesium 移植。数据处理管线（切片、重投影、缓存、金字塔、色带）与引擎无关，基本原样保留；渲染部分从 three.js 屏幕空间绘制改写为 Cesium 自定义 Primitive。

## 1. 从文件到屏幕

```mermaid
flowchart TD
  A[右上角 lil-gui：数据源] --> B[datas.ts：范围、行列数、坐标系、时间列表]
  B --> C[Worker：源范围三角剖分 → 与 Web 墨卡托瓦片求交]
  C --> D[切片结果：每块瓦片的顶点、uv、源图子范围]
  B --> E[主线程 fetch：某一时刻的整帧栅格]
  E --> F[Worker：取子范围 → OffscreenCanvas WebGL 重投影]
  D --> F
  F --> G[256×256 RGBA 纹理：数值打包 + 有效区掩膜]
  G --> H[LRU 缓存 + 空闲时向下采样金字塔]
  H --> I[Cesium DrawCommand：贴地瓦片网格]
  T[底部时间轴] --> J[前帧、后帧两张纹理 + 插值比例]
  J --> I
  K[色带：渐变 / 分级 / 唯一值] --> I
  I --> L[片元着色器：解码 → 插值 → 查色带]
  L --> M[Cesium 场景合成]
  N[矢量场：Worker 双线性采样] --> O[实例化箭头，叠加通道绘制]
  M --> O
```

阅读源码的顺序：先看 [index.vue](./index.vue) 的 `handleSelectData()`，它设置 `layer.source`、`layer.renderOpts` 并定位相机；再看 [TimeSeriesRasterLayer.ts](./lib/TimeSeriesRasterLayer.ts) 的 `rebuild()`，数据源在这里被送去 Worker 切片；渲染与调度集中在 [raster-instance.ts](./lib/raster-instance.ts)。

## 2. 与 ArcGIS 版的文件对应

| ArcGIS 版 | Cesium 版 | 说明 |
| --- | --- | --- |
| `index.vue` | [index.vue](./index.vue)、[ybPanl/index.vue](./ybPanl/index.vue) | 面板结构相同；时间轴改为页面内自带的组件 |
| `datas.ts` | [datas.ts](./datas.ts) | 坐标系由 `wkid`/WKT 改为 proj4 定义 |
| `colormappingGradient/Classbreak.vue` | 同名文件、新增 [colormappingUnique.vue](./colormappingUnique.vue) | 唯一值图例为两列布局 |
| `tile-grid-layer.ts` | [index.vue](./index.vue) 中的 `showGrid` | 改用 `TileCoordinatesImageryProvider` |
| `raster-split-debug.vue` | [split-debug.vue](./split-debug.vue) | 改用两个 `PolylineCollection` |
| `layer/index.ts`、`simple.ts`、`vector-field.ts` | [TimeSeriesRasterLayer.ts](./lib/TimeSeriesRasterLayer.ts)、[raster-instance.ts](./lib/raster-instance.ts) | 图层 + 渲染实例 |
| `layer/arrow-render.ts`、`three-misc.ts` | [arrows.ts](./lib/arrows.ts)、[shaders.ts](./lib/shaders.ts) | three.js 屏幕箭头 → Cesium 实例化箭头 |
| `layer/worker.ts` | [worker.ts](./lib/worker.ts)、[raster-worker-entry.ts](./lib/raster-worker-entry.ts) | ArcGIS worker → Vite 标准模块 Worker |
| `layer/glsl.ts` | [shaders.ts](./lib/shaders.ts)、[pack.ts](./lib/pack.ts) | GLSL 1.00 → GLSL ES 3.00 |
| `layer/reproject-split.ts` | [reproject-split.ts](./lib/reproject-split.ts) | arrugator 换为 npm 包，投影换为 proj4 |
| `tile.ts`、`quadtree.ts`、`LRU.ts`、`misc.ts`、`common.ts`、`project.ts`、`down-sampling.ts`、`decode*.ts` | [lib](./lib) 下同名文件 | 基本原样迁移 |
| — | [tile-scheme.ts](./lib/tile-scheme.ts)、[view-state.ts](./lib/view-state.ts)、[tile-geometry.ts](./lib/tile-geometry.ts)、[color-mapping-data.ts](./lib/color-mapping-data.ts) | 新增：替代 `TileInfo`、`view.extent`、three.js 几何与纹理对象 |

## 3. 数据与坐标系

| 数据源 | 文件 | 栅格 | 帧数 | 坐标系 | 默认视图下的瓦片 |
| --- | --- | --- | ---: | --- | --- |
| 湖泊COD扩散 | `COD/COD_001.bin`… | 675×731，Float32 | 24（1–288 h，步长 12） | `EPSG:2437` 北京54 / 3度带 CM 117E | 9 块（13 级） |
| 溃坝水位模拟 | `溃坝/hs_699600.00sec.bin`… | 1298×927，Float32 | 步长 600 s | `EPSG:4549` CGCS2000 / 3度带 CM 120E | 12 块 |
| 溃坝流场模拟 | `vector-field/v_705000.00sec.tif`… | 1298×927，u、v 交错 | 71（步长 600 s） | `EPSG:4549` | 仅在打开 background 时加载 |
| 土地分类模拟 | `clud/YR_lucc_1990.tif`… | 3502×1832，Uint16 | 7（1990–2020，步长 5） | Krasovsky 1940 Albers | 38 块（6 级） |
| UIS | `uis/YR_UIS_2000.tif`… | 15814×7114，Uint8 | 5（2000–2020，步长 5） | `EPSG:54009` Mollweide | 15 块；切片共 1629 块（9 级） |

文件都从 `${VITE_APP_MODELDATA}/timing-raster/` 读取，由 [datas.ts](./datas.ts) 的 `dataGetter` 在主线程用 `fetch` 取整帧，再把 `ArrayBuffer` 转移给 Worker。UIS 一帧约 112 MB，是 5 个数据源里最重的。

> **与原版不同的一处**：湖泊COD 在原版里写的是 `wkid: 2436`。2436 的假东偏是 37,500,000，而数据的 x 约 394,725，反算会得到无穷大；改成假东偏 500,000 的 2437 后，范围中心落在原版给定的中心点附近。这个判断来自数值核对，**没有来自数据提供方的确认**。

## 4. 重投影切片（Worker）

1. **三角剖分**：把源栅格的四个角点投影到 Web 墨卡托，用 arrugator 反复细分，直到每个三角形内的线性近似误差不超过约一个源像元在目标坐标系里的大小（[reproject-split.ts](./lib/reproject-split.ts) 的 `extentProjectionTriangulation`）。实测：湖泊COD 只有 2 个三角形，UIS 有 947 个。
2. **与瓦片求交**：三角网放进四叉树；对覆盖数据范围的每一块瓦片（外加 8 像素边距），找出相交的三角形，用 Sutherland–Hodgman 裁剪到瓦片矩形，记录目标坐标顶点、对应的源坐标（uv）和源图子范围。
3. **逐帧重投影**：对某个（瓦片，时刻），Worker 取出源图子范围上传为纹理，光栅化裁剪后的三角形，把结果画进 256×256 的纹理。标量栅格用 RGB 打包归一化数值、A 存有效区掩膜；矢量场用 RG 存 u、BA 存 v。
4. **金字塔**：空闲时把 4 个子瓦片向下采样成父瓦片，缩小时直接取父级纹理，不再回到源数据重投影。

如果源、目标坐标系相同，或者投影误差小到只需 2 个三角形，会跳过三角剖分，直接以目标瓦片为划分依据（`useDstTileSplit` 分支）。这条分支依赖「目标 → 源」的反投影来求每块瓦片的源图子范围。

## 5. Cesium 渲染

### 5.1 瓦片网格贴在椭球面上

每块瓦片是一个贴地网格（[tile-geometry.ts](./lib/tile-geometry.ts)）：按瓦片等级细分（2 级 64×64 格，6 级 4×4 格，7 级及以上 2×2 格），顶点用 `EncodedCartesian3` 拆成高位、低位两组 `vec3`，由 `czm_translateRelativeToEye` 还原，避免大地坐标下的精度抖动。纹理坐标 `st` 在 Web 墨卡托格网上是线性的，v=0 对应瓦片北边——与 Worker 里 `transferToImageBitmap` 得到的位图方向一致，所以不需要翻转。

瓦片位于椭球面高度 0。查看器的 `globe.depthTestAgainstTerrain` 为 false 时，Cesium 在地球pass之后会清空深度缓冲，高度 0 的几何可以画在球面之上。

### 5.2 时间插值与色带

每块瓦片的 `DrawCommand` 绑定两张纹理（前帧、后帧）和一个 0–1 的插值比例（[shaders.ts](./lib/shaders.ts)）。片元着色器先解码出数值，按比例插值，再查色带：

| 色带类型 | 查找方式 | 纹理内容 |
| --- | --- | --- |
| `gradient` | 归一化后的一维查表 | 渐变图 |
| `class-break` | 逐段比较 min/max | 每段 `[min, max, 打包颜色, alpha]` |
| `unique-value` | 值本身当作下标 | 每类的颜色与可见性 |

唯一值色带要求值落在 1..N。切换到这种色带时，主线程通知 Worker 建立「原始值 → 编码」表，已缓存的瓦片全部作废重投影。

### 5.3 可视范围与级数

Cesium 没有 `view.extent` 和 `resolution`，[view-state.ts](./lib/view-state.ts) 用 `camera.pickEllipsoid` 在屏幕上取 9×9 个点求可视范围的 Web 墨卡托包围盒，由屏幕中心的地面分辨率推算最接近的级数。级数被限制在 `[minLevel, baseLevel]`：放大超过 `baseLevel` 时显示放大的 `baseLevel` 瓦片，缩小时取金字塔父级。

## 6. 矢量场：背景色斑 + 实例化箭头

流场数据源有两种显示，可以同时打开：

- **箭头**（默认开）：在以 Web 墨卡托原点为锚点、间距为 `gap` 像素的规则网格上，由 Worker 对前、后两帧的双线性采样结果（新增的消息类型 `sampleVectorField`）做插值，得到每个网格点的 (u, v)。速度为 0 的点不画箭头。
- **背景色斑**（`background` 文件夹）：把速度大小当作标量，走与普通栅格完全相同的瓦片管线。

箭头用 `instanceDivisor` 画成实例化四边形（[arrows.ts](./lib/arrows.ts)）。四边形躺在地表切平面上，朝向由当地东、北方向合成，世界尺寸按每个点各自的地面分辨率换算，所以在俯视时保持设定的像素大小（`minSize`–`maxSize`）。

> **箭头画在叠加通道（`Pass.OVERLAY`）**。查看器默认开启 `orderIndependentTranslucency`，同一深度的两层半透明会被顺序无关混合平均，靠调整绘制顺序无法让箭头稳定压在背景色斑之上。叠加通道在全部半透明合成之后执行，深度测试仍然有效。

## 7. 线程模型

原版依赖 ArcGIS 自带的 worker 加载器。这里改为 Vite 的标准写法：

```ts
new Worker(new URL("./raster-worker-entry.ts", import.meta.url), {type: "module"})
```

线程数取 `min(4, hardwareConcurrency - 2)`，在页面创建图层时建立并常驻。每个数据源在每个线程里各建一个重投影上下文（`MessagePort`），切换数据源只关闭旧上下文。每一帧数据按 `时刻序号 % 线程数` 固定分配给一个线程，每个线程缓存最近 5 帧。

`new Worker(..., options)` 的 `options` 必须是静态字面量，Vite 才能识别并单独打包入口；写成带变量的对象会在开发服务器上直接返回 500。

## 8. 页面与交互

| 控件 | 位置 | 作用 |
| --- | --- | --- |
| `showGrid` | Controls | 影像瓦片分割线与 L/X/Y 编号 |
| `数据源` | Controls | 切换数据源，同时重设相机、时间轴和可见控件 |
| `showDebugBorder` / `showTileSplit` / `showProjectMesh` | 图层渲染控制 | 瓦片边框；点击列表项查看该瓦片的三角网（红：原始，青：裁剪后）；整体投影三角网（品红） |
| `renderSampling` | 图层渲染控制 | `nearest` / `linear` |
| `opacity`、`colorMapping` | 图层渲染控制 | 透明度；在数据源提供的色带之间切换 |
| `showArrow`、`arrow`、`gap`、`minSize`、`maxSize` | 仅流场 | 箭头显隐、图片、间距与尺寸 |
| `colorSelect`、`arrowColor` | 仅流场 | 色带着色 / 图片原色 / 自选颜色 |
| `showBackground`、`backgroundAlpha` | 仅流场 | 背景色斑 |

图例通过 `Teleport` 渲染进 lil-gui 文件夹内部，箭头图片预览渲染进对应的控制器。离开页面时 `onBeforeUnmount()` 销毁 GUI、移除 Primitive 与影像层，`layer.destroy()` 负责终止 Worker 并释放纹理、顶点数组、着色器程序。

## 9. 与原版的差异

**有意保留的差异**

- 坐标系用 proj4 字符串声明，不再依赖 ArcGIS 的 `wkid`/WKT；湖泊COD 改用 `EPSG:2437`（见第 3 节）。
- 箭头从 three.js 的屏幕空间实例化四边形，改为贴在椭球面切平面上的实例化四边形，并放入叠加通道。
- 瓦片 LOD 沿用 ArcGIS `TileInfo.create(3857, 256)` 的分级（[tile-scheme.ts](./lib/tile-scheme.ts)），瓦片编号与 Cesium `WebMercatorTilingScheme` 一致，所以 `showGrid` 画出的编号可以用来对照切片编号。注意 `showGrid` 标注的是**底图影像**当前的瓦片级数，不一定等于图层当前渲染的级数。
- `debug` 与 `verbose` 拆成两个开关：只有打开 `debug` 才会在切片时收集三角网数据。
- 新增唯一值图例组件；`formData.gap` 默认值与 `renderOpts` 统一为 40（原版两处分别写成 10 和 40）。

**顺带修正的原版问题**

- 同坐标系分支（`useDstTileSplit`）在原版里没有计算 `dstCoverTiles`，进入该分支会得到空结果。
- `handleColorMappingChange` 在 `mapping` 为空时没有立即返回。
- `extractVectorFieldSubRegion` 里残留一条 `debugger` 语句。
- 基础调度器的 `onError` 直接 `throw`，错误会变成未捕获异常；现在交给 `layer.onError` 显示。

## 10. 验证情况与排查

**已验证**（开发服务器 + Chrome，5 个数据源逐个打开）

- 5 个数据源都能加载并显示，色斑范围与底图上的湖泊、河道、城市轮廓吻合；时间轴播放时内容随时刻变化。
- 分级设色、渐变、唯一值三种色带；透明度；`nearest` / `linear`。
- 流场：箭头、背景色斑、三者叠加关系、色带着色 / 自选颜色、三种箭头图片、倾斜视角。
- 放大超过 `baseLevel` 与缩小到父级金字塔；离开页面后图层、面板、时间轴、调试折线全部移除，再次进入可正常加载。
- `vite build --mode staging` 的产物：Worker 入口被单独打包为 `raster-worker-entry-*.js`，用静态服务打开构建产物，默认数据源可正常加载显示。

> 本机执行 `vite build` 在打包阶段会超出 Node 默认堆上限（约 4 GB）而中止，与模块本身无关：全部模块转换成功后才内存不足，加大堆（`NODE_OPTIONS=--max-old-space-size=14336`）后约 1.5 分钟完成。

**未验证**

- 只在 Chrome 下、`devicePixelRatio = 1`、未开启地形的查看器里测过；高分屏、开启地形、其他浏览器未测。
- 箭头方向依赖数据里 v 分量以北为正的约定，只做了「指向下游」的目视判断，没有与模型结果逐点比对。
- 长时间播放的内存占用没有测量；UIS 每帧约 112 MB，线程内最多各缓存 5 帧。

**排查顺序**

1. **右上角提示正在重投影瓦片…一直不消失**：数据请求发往 `${VITE_APP_MODELDATA}`，先确认该地址可访问、浏览器控制台里有没有 CORS 或 404。
2. **提示栅格范围投影后没有覆盖任何瓦片**：`source.extent` 与 `source.crs` 不匹配，先核对坐标系。
3. **色斑位置整体偏移**：先看 `showProjectMesh` 画出的源范围四角是否落在底图上正确的位置，再怀疑坐标系。
4. **图例有数值但地图无图形**：依次检查相机是否在数据范围内、`layer.opacity`、着色器编译错误（控制台）。
5. **箭头看不见**：流场数据里大部分像元速度恰为 0，只有河道附近有非零值；低速区的箭头用色带着色时与背景同色，可切到「自选颜色」确认。
6. 当前使用了 Cesium 未公开的渲染接口（`DrawCommand`、`VertexArray` 等），**升级 Cesium 后需要重新验证**。1.132 的 `frameState` 上没有 `drawingBufferWidth/Height`，可视范围改用画布的 CSS 尺寸计算。
