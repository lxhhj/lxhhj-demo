# Cesium 时序克里金插值（tsKriging）

入口：`/#/cesiumLast/Water/tsKriging`。在右上角选择数据源，拖动底部时间轴。默认使用 `data2`，无需打开模拟即可观察时序变化。

## 1. 先看懂地图上的三个范围

| 地图元素 | 表示什么 | 如何控制 |
| --- | --- | --- |
| 青色内框 | 当前全部站点的经纬度最小外接矩形，包含当时缺测的站点 | 范围线框 |
| 红色外框 | 实际计算网格及贴地矩形的覆盖范围 | 范围线框 |
| 不规则色斑边缘 | 数据源提供的多边形边界；色带透明和数值截断也会影响可见范围 | 边界裁剪（`clip`） |

**操作对照**：保留线框，关闭边界裁剪，再关闭高低值截断并选择分级色带，可以查看整个红框中的预测结果。重新开启裁剪，边界以外的颜色消失，两条线仍保留。单独关闭范围线框，只隐藏辅助线，不改变任何插值结果。

原版 `arcgis/component/main/tsKriging/index.vue` 中，`addRect()` 画出 `pointsExtent` 及其 `expand(1.5)`；`clip` 则只修改 `layer.renderOpts.useClip`。部分数据源的手写 `pointsExtent` 与实际坐标不符，Cesium 版的 `index.vue → updateExtents()` 改用当前站点和 `gridFor()` 动态计算。两条闭合折线由一个 `GroundPolylinePrimitive` 批量绘制，使用 `ArcType.RHUMB` 使横边沿纬线、竖边沿经线。切换数据源或调整网格分割数时重建。

青框不是站点凸包，更不代表预测可靠区。红框内、青框外没有站点，显示的是外推结果；青框内也可能有大片区域缺少观测。裁剪仅限定显示范围，不会把边界当作插值约束。

## 2. 数据流与文件职责

```text
index.vue：选择数据源、定位、时间轴、控制面板、站点和线框
  ├─ data.ts：points / rings / times / frames
  ├─ grid.ts：投影、归一化、网格参数和经纬度外边界
  └─ TimeSeriesKrigingLayer.setTime(t)：选取前后时次
       ├─ 命中缓存 → 复用标量纹理和数值范围
       └─ 未命中 → worker.ts：训练、预测、传回 Float32Array
                        ↓
          encode() → 前后帧纹理 A/B + 两组解码参数
          maskFor() → 边界掩膜（不随播放时间变化）
                        ↓
          GroundPrimitive → 材质采样 → 时间混合 → 色带 → 透明度
```

| 数据源 | 站点 | 小时帧 | 数值来源 |
| --- | ---: | ---: | --- |
| data | 23 | 72 | 原示例站点，每小时随机值；本次页面加载期间复用 |
| data1 | 97 | 72 | 公安县网格中心点，每小时随机值；不是实测值 |
| data2 | 50 | 24 | `data2/point.js`，按 `devCode` 对齐，沿用原版一天的左闭右开区间 |
| data3 | 41 | 24 | 靖州固定数组；可选模拟模式叠加移动的数值峰 |

`data2` 中的 `null` 转为 `NaN`，Worker 同时过滤该时次缺测的坐标和数值，不补零。站点标签显示 `—`；两帧之间任一端缺测时，标签也不显示数值。插值面由该时次其他有效站点预测，因此缺测点处仍可能有颜色。示例未明确业务单位，不能仅凭颜色解释为降雨量或位移。

## 3. 从站点坐标到计算网格

`grid.ts → createGrid()` 将经纬度转换为弧度，再转换到 Web Mercator 平面。公式中 `R = 6378137`，`λ` 是经度，`φ` 是纬度：

```text
X = R × λ
Y = R × asinh(tan(φ))
```

设投影外接框中心为 `(cx, cy)`，半宽、半高为 `dx, dy`，取 `r = min(dx, dy)`。所有站点统一变换为 `((X-cx)/r, (Y-cy)/r)`。减掉中心避免大坐标带来的浮点精度损失；两个轴使用相同尺度，保留投影平面上的距离比例。

网格以原中心为基准，宽高各扩大至 1.5 倍，即每侧增加原尺寸的 25%。短边划分 `split` 格，默认 50，可选 10–200：

```text
西南角 = (-1.5 × dx/r, -1.5 × dy/r)
格长   = 3 / split
列数   = ceil(dx/r × split)
行数   = ceil(dy/r × split)
像元中心 = 西南角 + (列号 + 0.5, 行号 + 0.5) × 格长
```

长边向上取整后可能多出不足一格，因此红框按实际列数和行数反投影，而不是直接把青框经纬度扩大 1.5 倍。改变精度时红框东边或北边可能轻微移动。网格以站点为依据；若新数据的裁剪多边形超出红框，超出部分没有纹理可显示。

## 4. Worker 如何计算一帧

`worker.ts` 复用 `../weatherSample/kriging-webgl/` 的算法。有效站点少于三个时报告错误；全部有效值相同则直接填充常量网格。其他情况下调用 `train(values, xs, ys, 'exponential', 0, 100)` 训练指数变异函数，再对每个像元中心预测。

支持离屏 WebGL 时尝试在 Worker 中用 `generate_WEBGL` 生成浮点网格。读回后检查数组长度、有限值，以及四角和中心与 CPU `predict()` 的绝对误差是否均小于 `0.001`。验证失败或计算抛错则在该 Worker 中改走 CPU。结果第 0 行对应南侧，通过可转移的 `ArrayBuffer` 返回主线程。

这里有两个不同的 GPU 工作阶段：Worker 负责**生成网格**，Cesium 材质负责**显示网格**。前者可以回退到 CPU，后者仍需要浏览器支持 Cesium 的 WebGL 贴地材质渲染。

## 5. 地图渲染详解

### 5.1 一张贴地矩形，而不是每个像元一个面

`TimeSeriesKrigingLayer.ts → setTime()` 在首批纹理就绪后创建 `RectangleGeometry`，使用网格反投影得到的 `west/south/east/north` 作为四边。几何实例交给 `GroundPrimitive`，挂在共享 Viewer 的 `scene.groundPrimitives` 中。`MaterialAppearance` 使用 `flat: true`、`translucent: true`，仅对 `ClassificationType.TERRAIN` 分类，不给 3D Tiles 建筑着色。`allowPicking: false` 表示此面不参与拾取。

相机移动时由 Cesium 处理贴地投影和屏幕栅格化。时间变化不逐格重建几何体。站点、标签、线框分别是独立图形，不经过色带和边界掩膜。

### 5.2 把浮点值编码进纹理，而不是提前画成颜色

`encode()` 为每帧求 `min` 和 `span = max-min`，把数值量化到 0–65535。高 8 位写入 R，低 8 位写入 G，Alpha 固定为 255。Worker 从南向北排列，Canvas 从上向下写入，因此网格第 `y` 行写入 Canvas 的 `height-1-y` 行。

```text
n = round((value - min) / (span || 1) × 65535)
R = n >> 8，G = n & 255
着色器解码 = min + span × (256 × texture.r + texture.g) / 257
```

采样通道已经除以 255，且 `65535 = 255 × 257`，因此解码分母是 257。常量帧 `span=0`，自然还原为 `min`。解码对通道值是线性的，可以先让纹理硬件做双线性采样，再解出标量。每帧范围独立，不能拿 A 帧的 `rangeA` 解 B 帧。

### 5.3 边界掩膜和标量网格使用不同的纵坐标

`maskFor()` 创建 2048 × 2048 的 Canvas。多边形顶点按经纬度映射，横坐标为 `(lon-west)/(east-west)`，Canvas 纵坐标为 `(north-lat)/(north-south)`。所有环通过 `fill('evenodd')` 填充，孔洞保留透明；重叠外环也按奇偶规则处理，不等同于几何并集。

材质先用 `inputData.st` 采样掩膜 Alpha，再修正用于数值纹理的纵坐标。原因是掩膜按经纬度绘制，而网格沿墨卡托 Y 轴等距：

```text
lat = mix(south, north, st.y)                   // 弧度
M(φ) = log(tan(π/4 + φ/2))
uv.x = st.x
uv.y = (M(lat) - M(south)) / (M(north) - M(south))
```

关闭 `clip` 时 `coverage = 1`，不重新训练、不重新裁切网格。开启时 `coverage` 取掩膜 Alpha。最终透明度是 `色带 Alpha × coverage`。因此即使关闭裁剪，渐变透明端和高低值截断仍可能让部分像元不可见。

### 5.4 空间采样、时间插值、颜色映射的顺序

1. **空间采样**：线性模式直接采样；最近邻模式把 UV 对齐到 `(floor(uv × dimensions) + 0.5) / dimensions`，便于观察像元。此开关不改变克里金训练参数。
2. **时间定位**：从 `times` 找到包围当前时刻的 A、B。恰好命中原时次时只需要该帧；超出区间则取端点。
3. **先解码再混合**：分别还原两个网格值，按 `fraction = (t-A)/(B-A)` 混合。例如 15:00 为 2、16:00 为 8，则 15:30 先得到 5，再查 5 的色带。不是把两种颜色各叠加一半。
4. **着色**：分级模式使用 `breaks` 的上限逐段判断；渐变模式将标量除以 11 后按 `stops` 插值。低端截断条件为 `v <= 下限`，高端为 `v > 上限`。当前分级范围 1–15，渐变范围 0–11。未截断的越界值沿用端色；`data2` 个别值超过 100，大片同色不一定是数据没变化。
5. **输出**：写入 `m.diffuse` 和 `m.alpha`。站点标签由主线程对观测值按相同比例混合，保留一位小数；它们不是从网格反采样的结果。

### 5.5 图层如何组织，为什么线框和色斑可以独立开关

地图使用父页面创建的共享 `Viewer`。图层按用途分别加入两个集合，下面是对象归属关系，不表示绘制先后顺序：

```text
viewer.scene
├─ groundPrimitives
│  ├─ GroundPrimitive              插值面：矩形 + 自定义材质
│  └─ GroundPolylinePrimitive      范围线框：两个 GeometryInstance
│     ├─ CYAN                      站点外接矩形
│     └─ RED                       网格实际外边界
└─ primitives
   ├─ PointPrimitiveCollection     白色站点
   └─ LabelCollection              站点数值或缺测标记
```

[页面组件](./index.vue) 的 `updateExtents()` 从西南角出发，依次连接东南、东北、西北三个角，用 `loop: true` 闭合。每个实例用 `ColorGeometryInstanceAttribute` 保存自己的颜色，共用一个 `PolylineColorAppearance`，线宽为 3 像素。`范围线框` 只切换 `outlines.show` 并请求重绘，与材质的 `useClip` 没有依赖关系。右上角青蓝、红色图例是界面说明，不属于地图图层，隐藏线框后仍可查看。

站点与标签以经纬度和默认高度构建世界坐标，没有从插值纹理反推位置。两者设置 `disableDepthTestDistance: Infinity`，避免被地形遮挡；这不等于对地形采样。倾斜视角下如果启用起伏明显的地形，需要区分贴地的面和线、未采样地形高程的站点及标签。

### 5.6 从时间轴到屏幕：以 data2 的 15:30 为例

默认 `split = 50`，按 [grid.ts](./grid.ts) 实算为 **86 列 × 50 行**。红框西南角约为 `(119.672743°, 49.369796°)`，东北角约为 `(119.798207°, 49.417273°)`。每帧有 4,300 个标量，不是 4,300 个 Cesium 图形。放大地图只会让相同网格覆盖更多屏幕像素，不会自动增加预测点。

```mermaid
sequenceDiagram
    participant UI as 时间轴与页面
    participant L as TimeSeriesKrigingLayer
    participant W as Worker
    participant G as Cesium 材质
    UI->>L: setTime(15:30)
    L->>L: 找到 15:00、16:00，计算比例 0.5
    loop 每个不同的输入帧
        alt 缓存命中
            L->>L: 复用正在计算或已完成的 Promise
        else 缓存未命中
            L->>W: id、网格参数、站点值
            W-->>L: id、Float32Array
            L->>L: encode 生成 Canvas 和数值范围
        end
    end
    L->>L: 等待两帧完成，检查请求序号
    L->>G: 设置 A/B 纹理、解码范围和 fraction
    L->>UI: 按相同比例刷新标签
    L->>G: scene.requestRender()
    G->>G: 对可见片元采样、混合、着色、裁剪
```

2025-08-25 15:00 和 16:00 两帧分别有 40、41 个有效站点，各自独立训练。第一个站点的值分别是 `1.2649` 和 `1.2042`，15:30 的标签计算为 `(1.2649 + 1.2042) / 2 = 1.23455`，页面保留一位小数显示 `1.2`。同一位置的地图颜色来自两幅预测网格，不保证与标签数值严格一致。尤其是缺测站点集合变化时，**先逐帧预测再混合**与**先混合站点值再训练**是不同的计算过程。

### 5.7 材质输入与刷新成本

[TimeSeriesKrigingLayer.ts](./TimeSeriesKrigingLayer.ts) 的 `createMaterial()` 声明参数，`configure()` 更新显示选项，`setTime()` 更新帧数据。排查显示问题时，可按下表区分是哪一阶段的输入发生变化。

| 操作 | 主要变化 | 是否重新做空间预测 |
| --- | --- | --- |
| 同一对小时帧之间播放 | `fraction` 改变，复用两幅标量纹理，更新标签 | 两帧已缓存时不需要 |
| 跨过整点或跳转 | 更新 `frameA/B` 和各自的 `rangeA/B` | 只计算缓存未命中的输入 |
| 切换最近邻与线性 | `useNearest` 决定是否把 UV 移到像元中心，`dimensions` 提供列行数 | 不因采样切换而重算 |
| 切换裁剪 | `useClip` 决定是否读取 `boundaryMask` 的 Alpha | 不需要 |
| 修改色带、截断 | `useGradient`、`cutLow`、`cutHigh` 改变标量到颜色的映射 | 不需要 |
| 切换范围线框 | 仅修改贴地线对象的 `show` | 不需要 |
| 修改分割数 | 重建网格、线框、掩膜、材质和贴地矩形，清空旧帧 | 需要 |
| 切换数据源 | 换站点、边界和时次，重置相机和时间轴，新建图层 | 需要 |

**成本判断**：对固定区域，短边从 50 格调到 100 格，长边也约翻倍，预测点数约为原来的 4 倍。默认 `data2` 单帧浮点数组为 `86 × 50 × 4 = 17,200` 字节；2048² 的 RGBA 掩膜按未压缩像素计算约 16 MiB。这两个数字不包含额外的 Canvas、GPU 副本及驱动开销。提高分割数主要改善数值网格的空间分辨率，不会提高边界掩膜分辨率；若只有行政边缘呈锯齿，应先检查 `maskFor()` 和边界数据。

## 6. 更新、缓存和排查

- `frame()` 以站点值序列为键，最多保留 6 个帧 Promise。相同输入可复用正在计算或已完成的帧，`data3` 固定模式因而始终显示同一幅图。
- 快速拖动时 `sequence` 阻止旧结果覆盖新时间。已发出的旧计算不一定立即停止。更换数据源时暂停播放、销毁旧图层、重建时间轴和站点；调整精度时重建网格、掩膜与贴地面。
- 色带、采样和裁剪通过材质 uniform 更新，通常复用当前帧。离页时清理 Worker、缓存、材质、Primitive、线框、点和标签，不销毁共享 Viewer。
- **排查建议**：先用 `data2`、分级色带、关闭截断和裁剪确认红框覆盖；再打开裁剪看边界。若颜色不变，检查是否选择了固定数据或色带饱和；若图形上下颠倒，检查 Worker 行序、Canvas 翻行及材质纵坐标；若只有站点没有面，检查面板错误和浏览器对贴地材质的支持。
