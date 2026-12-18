# WaterMesh — 非结构三角网二维水动力（方案 B 实现）

> 路由：`#/cesiumLast/Water/WaterMesh`
> 菜单：「water → 水动力网格(三角网)」
> 数据：`./data/110901/`（由 `tools/nc2mesh.py` 从 `110901.nc` 生成）

## 功能

- **三角网直渲**：直接用 NC 的 `vertices` / `triangles`（185,741 顶点 / 369,537 三角形）渲染，不做栅格化
- **5 个标量变量**：`H`（水深）、`Vel`（流速大小）、`U`、`V`（流速分量）、`Z`（水位）
  - H / Vel / Z：顺序色带（与 twoWater 一致），范围 `min ~ p95`
  - U / V：正负值 → 发散色带（蓝-白-红），范围 `±p95abs`
- **水面高度**：顶点着色器 `ECEF(h=0) + 法向 * Z`，随帧对插值动态变化
- **流场**：GPU 粒子流（WebGL2），粒子沿三角网 U/V 流场运动；带拖尾、按速度着色；叠加**流向箭头**（按湿区均匀采样，方向=U/V，长度/颜色=流速，默认开，GUI 可关）；可调 粒子数/推进/拖尾/亮度/粒子大小/寿命/回收流速/混合模式
- **网格线**：可选开关（默认开：显示全部三角形网格边线，湿区跟随水面高度、干区用兜底高程）
- **时间轴**：`ybPanl` 复用；176 帧、1 小时/帧；默认从**洪峰帧**（帧 52，2006-07-03 04:00，湿顶点最多 9634）开始，时间轴范围仍从首个有效帧（帧 39）起可回拖看涨水过程；面板显示真实日期（timeOffset = 数据起始时间）
- **图例 / 透明度 / 定位**

## 目录

```
WaterMesh/
├── index.vue              页面组件（路由入口）
├── env.d.ts               vite/client 类型引用（?url 资源导入）
├── lib/
│   ├── mesh-data.ts       数据加载（meta/mesh/frames/lookup/triVerts/seeds）+ 帧稀疏访问 + 打包成顶点纹理数据
│   ├── mesh-layer.ts      Cesium 自定义 Primitive：5 变量着色 + Z 高度 + 网格线
│   └── mesh-particle.ts   WebGL2 粒子流（mesh 原生采样 U/V）
├── tools/
│   └── nc2mesh.py         NC → mesh 数据包转换脚本
└── data/110901/           110901.nc 生成的数据包（约 23 MB）
    ├── meta.json
    ├── mesh.bin
    ├── frames.bin
    ├── lookup.bin
    ├── triVerts.bin
    └── seeds.bin
```

## 数据包格式（`data/110901/`）

| 文件 | 内容 |
|---|---|
| `meta.json` | 顶点/三角形数、CRS、bbox/center、时间（相对秒）、ranges、帧偏移表、纹理尺寸等 |
| `mesh.bin` | `TWMESH01` + uint32 顶点数 + uint32 三角形数 + float64 lonlat[2N]（WGS84）+ uint32 triangles[3M]（0-based） |
| `frames.bin` | 逐帧稀疏: `uint32 wetCount` + `uint32 indices[wet]` + `float32 H/Z/U/V[wet]`（小端） |
| `lookup.bin` | 5 m 网格（386×767，bbox 经纬度 UV 空间）RGBA32F：`(triId, w0, w1, w2)`，`triId=-1` 表示不在网格；row 0 = 南 |
| `triVerts.bin` | 三角形 → 顶点号纹理 RGBA32F `(v0,v1,v2,0)`，512×722 |
| `seeds.bin` | 任意帧为湿的顶点号并集（9637 个，uint32），粒子重生用种子 |

说明：
- 每帧 `H/Z/U/V` 的干湿掩膜完全一致，所以共用一份湿顶点索引（全量稀疏样本 258,808 个，`frames.bin` 仅 4.94 MB）
- 顶点值纹理排布：`vertexTex 512×363`，顶点号 `i` 在 texel `(i % 512, i / 512)`，RGBA = (H, Z, U, V)，干区 = `-9999`
- `lookup.bin` 建立在 **bbox 经纬度 UV** 网格上（与网格 `a_uv`、粒子 UV、种子 UV 同一定义），每格中心再转 EPSG:4547 投影坐标做三角形定位，避免高斯投影子午线收敛（边缘 ~28 m）导致的查表错位

## 转换脚本

```bash
python tools/nc2mesh.py \
  --nc D:/project/largeWaterCloud/cz-slf3.0/cz-slf-file/NC/HydrodynamicModel2/110901.nc \
  --out data/110901 --name 110901
```

依赖：`pip install numpy netCDF4 pyproj`

源 NC 约定：`vertices(float64 N×3, EPSG:4547, z=0)`、`triangles(int32 M×3)`、`time_stamp`、`water_depth/water_surface/vx_values/vy_values`（float32，NaN=干）。
如换其它 NC（110902 等）：改脚本参数生成对应目录，再把 `lib/mesh-data.ts` 顶部的 `data/110901/...` 导入路径改成新目录（或稍后参数化）。

## 渲染实现要点

### 标量（`lib/mesh-layer.ts`）
- 自写 Cesium `DrawCommand` + `ShaderProgram`（参考 cz-fixed `flood-primitives.ts`）
- 顶点属性：`positionHigh/Low`（ECEF 高低位拆分）、`a_normal`、`a_index`、`a_uv`
- 顶点着色器：按顶点号 `texelFetch` 取两帧 RGBA 数据并 `u_blend` 混合；干顶点透明；高度 `positionLow + a_normal * Z`
- 片元着色器：H/Vel/Z 使用 5 段顺序色带；U/V 使用发散色带；`Vel = sqrt(U²+V²)`
- 网格线：同一套顶点属性 + LINES 索引，绘制全部三角形网格边线（干区顶点用 `u_zFallback` 兜底高程），略抬高 `u_lineOffset`
- 时间：`FrameStore.locateTime(t)` → 相邻帧对 `(i, j)` + `blend`；帧对变化才重传纹理

### 粒子流（`lib/mesh-particle.ts`）
- WebGL2 离屏画布随相机可视子域和屏幕投影像素自适应调整（DPR×1.1，96–4096 限幅）；`lookup.bin` 仍固定 386×767，只用来查询速度场，不再决定显示贴图的清晰度
- 粒子在局部画布 UV 中运动，查询 U/V 时换算为全域 bbox UV；视口变化会重筛种子、重排箭头并清除旧域拖尾
- 速度采样（GLSL `sampleVel`）：局部粒子 UV → 全域 UV → 固定 386×767 lookup 纹理拿 `(triId, w0, w1, w2)` → `triVerts` 纹理拿 3 个顶点号 → 顶点数据纹理取两帧 U/V 并插值 → 重心加权。放大后的显示清晰度提高，但速度场精度仍受 lookup 格中心查表限制
- 行为沿用 twoWater：`advect/fade/life/dropRate/brightness/pointSize/blendMode`；出界/干区/低速/超寿命 → 回到**该粒子固定的种子点**（与 twoWater 原实现一致，不随机跳点，避免闪烁）
- 流向箭头：从种子顶点按 16 px 网格分桶取锚点（约 100 个），用当前帧对的 U/V 画在 2D 画布上（方向 `atan2(-V,U)`，长度随流速，颜色同速度色带），与粒子画布合成后一起拷入 Cesium Texture
- 拖尾画布每帧拷入 Cesium Texture，由 `MeshLayer` 片元着色器在 `mode=particle` 时按 `v_uv` 采样，贴到水面几何上

## 前端控件（lil-gui）

- 类型：水深 H / 流速 Vel / X 分量 U / Y 分量 V / 水位 Z / 粒子流
- 透明度、网格线、定位
- 粒子流：混合模式、粒子数（65k/262k/1M）、推进、拖尾保留、亮度、粒子大小、寿命、回收流速、流向箭头、重置

## 注意

- 源网格顶点 `z` 全 0，没有地形高程；水面高度用 NC 的 `water_surface`（约 145–159 m），地形来自 `${VITE_APP_GISDATA}/cz/dem/chenzhouDem`
- 前 39 帧全干（NaN）；首个有效帧 39 只有 202 个湿顶点，默认从洪峰帧 52（9634 个湿顶点）起播，避免开场湿区过小导致粒子全挤在一处反复重生（看起来像闪烁）
- 相机默认高度 7500 m（该 viewer 的水平 FOV 60° → 垂直约 32°，4200 m 时网格上下会超出屏幕）
- 页面挂载时临时把 `viewer.scene.globe.depthTestAgainstTerrain = true`（避免水面边界裙边透出地形），卸载还原
- 调试句柄（与 twoWater 一致）：`window.__meshLayer` / `__meshParticle` / `__meshViewer` / `__meshSetTime(sec)`
