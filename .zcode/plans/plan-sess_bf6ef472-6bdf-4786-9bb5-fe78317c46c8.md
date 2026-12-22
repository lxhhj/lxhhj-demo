## 背景与源码分析
原版是**下垫面分类专题图**，不是水面模拟，也不需要 ArcGIS 服务。`baseSurface/landcoverLayer.ts:65–150` 从本地 `ALL.pmtiles`（约 24 MB）按需读取 MVT 矢量瓦片，按 `all` 图层的 `class_id` 给多边形填色，再把 Canvas 交给 ArcGIS。`index.vue:7–58` 负责图例和图层生命周期。

建议保留原数据和绘制算法，把 ArcGIS 的 `BaseTileLayer` 换成 **Cesium 自定义 ImageryProvider + ImageryLayer**。这样可以贴合地球和地形，不需要把全部面转成 Entity，也不用新增后端服务。

## 实施范围
1. 在 `src/views/cesiumLast/component/water/baseSurface/` 新建独立模块，复制原版 `ALL.pmtiles`，通过 `?url` 引用，保留原工程不动。核对 `package.json` 和锁文件，仅补齐缺失的 PMTiles、MVT、PBF 和 gzip 依赖。
2. 在 `landcoverLayer.ts` 实现瓦片提供器。读取文件头确定覆盖范围和数据层级，采用 `WebMercatorTilingScheme`，正确映射 Cesium 的 `(x, y, level)` 到 PMTiles 的 `(z, x, y)`。保留 256 像素瓦片、九类原色、孔洞填充、缺瓦片和超层级时的父瓦片裁绘；无数据处透明。优先使用 HTTP Range，不支持时复用一次完整下载，并区分网络错误与空瓦片。
3. 在 `index.vue` 复用共享 Viewer。原版勾选树节点才显示；新版把**进入独立页面视为勾选**，自动显示并定位到数据范围。右上角沿用水情模块的 lil-gui，提供显隐、透明度和九分类图例。参考 `water/tsRaster/index.vue:347–369` 注册全图定位；离开时清理图层、面板和定位回调，防止异步加载完成后重新挂载。
4. 在 `src/router/index.ts:232–238` 的 Water 分组新增 `baseSurface` 懒加载路由，入口 `/#/cesiumLast/Water/baseSurface`。沿用现有菜单生成逻辑，不修改共享地图、其他水情模块或 ArcGIS 版本，保留工作区已有改动。

## 验证
- 抽查真实瓦片的范围、层级、分类值和颜色，核对代表性地物与底图的配准、孔洞及瓦片接缝。
- 浏览器验证首次定位、拉远与放大、倾斜视角、显隐、透明度、全图和反复切换页面；检查控制台及网络请求，确认没有重复整包下载或图层残留。
- 检查构建后的资源路径及项目子路径部署兼容性，使用项目外输出目录验证构建。分别报告已通过和未能实测的项目。