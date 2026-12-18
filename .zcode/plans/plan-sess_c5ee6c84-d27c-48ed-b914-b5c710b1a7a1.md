## 背景与代码分析
原版 `src/views/arcgis/component/main/tsFeature/index.vue:168-294` 播放的是预先算好的模型结果，不在浏览器里计算污染扩散。节点、管线、分区分别用点、线、面表示。GeoJSON 决定要素顺序，`.bin` 按「时间帧 × 要素序号」保存浮点值。原版从 2022-02-02 08:00 开始，每小时一帧，共 288 帧。

**建议保留数据协议和交互，用 Cesium 原生渲染替换 ArcGIS 图层。** 原版 `layer/index.ts` 和 `layer/vt.worker.ts` 依赖 ArcGIS 二维瓦片、投影和拾取机制，不能直接挂到 Cesium。新版本独立放在 `src/views/cesiumLast/component/water/tsFeature/`，不修改 ArcGIS 原版、已有水动力模块或服务地址。

## 实施步骤
1. **数据读取**：新增 `lib/feature-data.ts`，沿用 `VITE_APP_MODELDATA/timing-graphic` 下的几何和指标文件，保留原始大小写及 `velocitt` 等文件名。校验二进制长度，保留原始要素索引，避免异常几何造成后续数据错位。缓存几何，快速切换时取消过期请求。
2. **时序渲染**：新增 `lib/feature-layer.ts` 及着色器。用 Cesium Primitive 分批构建点、线、面几何，保留要素编号。参考 `twoWater/lib/time-series-layer.ts` 的相邻帧插值方式，跨帧时更新数据纹理，帧间只调整插值系数，先插值数值再映射颜色。切换指标不重建几何。使用 Cesium 拾取并高亮选中要素，点击空白清除。原版瓦片网格开关改为显示 Cesium 对应层级的参考网格。
3. **页面与菜单**：新增 `index.vue`，参考 `WaterMesh/index.vue` 获取共享 Viewer，复用 `twoWater/ybPanl.vue` 时间轴。默认定位原区域、加载节点 COD，提供数据源和指标切换、渐变与分级图例、点形状/大小/朝向及线宽控制。卸载时清理请求、事件、GUI 和渲染资源。仅在 `src/router/index.ts:171-196` 的 Water 子路由新增「污染物过程模拟」入口。

## 验证
- 执行项目构建；用已知数值检查首帧、中间插值、末帧及文件长度异常。
- 在浏览器中分别验证节点 COD、管线 flow、分区 runoff，检查时间拖动、色带、拾取、镜头倾斜和缩放，以及快速切换、离开再进入后是否残留图层。
- 若模型服务不可达，使用本地测试数据验证渲染，并明确列出未完成的真实数据验证项。