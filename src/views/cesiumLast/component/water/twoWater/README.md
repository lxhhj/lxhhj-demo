# twoWater 二维水动力模块 — 数据来源 / 存储格式 / 读取流程说明

> 模块目录：`src/views/cesiumLast/component/water/twoWater/`
> 路由：`#/cesiumLast/Water/twoWater`（`src/router/index.ts:185`）
> 线上数据根：`${VITE_APP_GISDATA}/jz/model/<工况>/`（staging 下为 `https://gnss.dashuiyun.cn/gisdata/jz/model/<工况>/`）
> 本地 nginx 数据目录：`D:\nginx-1.23.4\html\gisdata\jz\model\`

---

## 1. 模块概览

| 文件 | 作用 |
|---|---|
| `index.vue` | 页面入口：加载地形/倾斜摄影、构建图层、lil-gui 面板、时间轴、图例、鹰眼图 |
| `ybPanl.vue` | 底部时间播放条（相对毫秒，`timeOffset` 把显示日期校准到当天零点） |
| `lib/time-series-layer.ts` | **标量模式**图层：H（水深）/ Z（水位）/ Vel（流速）时序场渲染 |
| `lib/particle-flow-layer.ts` | **粒子流模式（UV）**图层：GPU 粒子沿 U/V 流场运动 |
| `lib/particle-sim.ts` | 粒子模拟核心（WebGL2：位置 ping-pong、推进、拖尾、着色） |
| `lib/lerc.worker.ts` | Web Worker：调用 `lerc` 包解码 LERC 文件 |
| `lib/extract-stations.ts` | 水位站点图层：读取 `extract.json`，图标 + 实时水位标注 |
| `lib/fence.ts` | 读取 `fence.bin`（粒子有效流区三角形） |
| `lib/geo.ts` | 角点/UV↔经纬度换算、地形网格采样、水面高程网格几何、有效值双线性采样 |

支持的三类显示方式（lil-gui「类型」下拉）：

| 选项 | 模式 | 变量 | 说明 |
|---|---|---|---|
| 水深 H | scalar | `H` | 水深（m） |
| 水位 Z | scalar | `Z` | 水位高程（m） |
| 流速 VEL | scalar | `Vel` | 流速（m/s） |
| 粒子流 UV | particle | `U` / `V` / `Z` | 流速矢量驱动的 GPU 粒子流 |

工况下拉（`index.vue:55`）：`0.5P`、`1P`、`2P`、`5P`。工况名中的 **P = 年超标频率（%）**，重现期 = `100 / P` 年：

| 工况 | 重现期 | 说明 |
|---|---|---|
| `0.5P` | 200 年一遇 | 默认工况 |
| `1P` | 100 年一遇 | |
| `2P` | 50 年一遇 | |
| `5P` | 20 年一遇 | |
| `0.2P` | 500 年一遇 | 磁盘存在，但**未接入 UI** |

---

## 2. 数据来源

### 2.1 业务来源

数据是**二维水动力洪水演算（Flood2D_jz）的后处理产物**。`COMPLETED.json` 记录了生成作业信息：

```json
{
  "status": "completed",
  "job_id": "job_20260915_001145_31f05c85",
  "scenario": "0.5P_QH_12H_293",
  "finished_at_utc": "2026-09-14T17:40:22.435807Z",
  "directory": "D:\\Flood2D_jz\\runs\\job_20260915_001145_31f05c85\\postprocess\\result",
  "extract_json": "D:\\Flood2D_jz\\runs\\job_20260915_001145_31f05c85\\postprocess\\result\\extract.json"
}
```

前端的 `meta.json` 注释提到分位数由 `build-meta-quantiles.mjs`（数据管线侧脚本）生成，说明整条数据管线是：

```
水动力模型计算
   ↓
postprocess/result  (meta.json + lerc/*.lerc + extract.json + fence.bin + mask.png + points/ + COMPLETED.json + viewer.html)
   ↓ 拷贝/发布
nginx 静态目录  html/gisdata/jz/model/<工况名>/
   ↓ HTTP(GET)
twoWater 前端图层读取渲染
```

### 2.2 目录结构（以 `0.5P` 为例，实测）

```
gisdata/jz/model/0.5P/            (磁盘实际目录名为 0.5p，Windows 不区分大小写)
├── meta.json          28 KB   元数据：网格、范围、时间、chunk 清单、色阶分位等
├── lerc/              175 MB  40 个 LERC 文件 = 5 变量 × 8 chunk（每 chunk 20 个时间帧）
│   ├── H_chunk000.lerc … H_chunk007.lerc
│   ├── Vel_chunk000.lerc … Vel_chunk007.lerc
│   ├── Z_chunk000.lerc … Z_chunk007.lerc
│   ├── U_chunk000.lerc … U_chunk007.lerc
│   └── V_chunk000.lerc … V_chunk007.lerc
├── extract.json       75 KB   站点/断面/淹没面积统计
├── fence.bin          12 KB   粒子流有效区三角形
├── mask.png           2.5 KB  1200×524 8 位灰度（前端应用未使用，viewer.html 用）
├── points/            146 个  145 个 {t}.csv + points.json（前端应用未使用）
├── viewer.html        160 KB  数据自带的独立调试预览页（非应用组件）
└── COMPLETED.json     0.4 KB  作业完成标记
```

各工况对比（实测）：

| 工况目录 | 网格 | 时间帧数 | 时长 | 每变量 chunk 数 | 大小 | COMPLETED |
|---|---|---|---|---|---|---|
| `0.5p`(UI 写 `0.5P`) | 1993×871 | 145 | 43200 s（12 h） | 8（每块 20 band） | 175 MB | ✅ |
| `1P` | 1993×871 | 145 | 43200 s | 8 | 164 MB | ✅ |
| `2P` | 1993×871 | 145 | 43200 s | 8 | 154 MB | ✅ |
| `5P` | 1993×871 | 13 | 43200 s | 1（13 band） | 12 MB | ✅ |
| `0.2P` | 1993×871 | 37 | 21600 s（6 h） | 2 | 36 MB | ❌（未完成） |

> 另有 5 个 hash 命名的目录（`f276ec8d…` 等），内容与上述工况为**同一 job 的副本**（`COMPLETED.json` 的 `job_id` 相同），前端不会访问，可忽略。
>
> ⚠️ **大小写注意**：磁盘上 0.5P 的真实目录名是 **`0.5p`（小写 p）**，而代码里 `scenarios` 写的是 `"0.5P"`。在 Windows nginx（大小写不敏感）上正常；如果数据迁到 Linux 文件系统，需要把目录改名为 `0.5P`，否则会 404。

---

## 3. 存储格式详解

### 3.1 坐标系与网格

`meta.json` 的网格参数（0.5P 实测）：

```json
{
  "grid": { "width": 1993, "height": 871, "cellsize": 5, "origin": [362620, 2937625] },
  "bbox": { "west": 109.621037675, "south": 26.542022535,
            "east": 109.721477524, "north": 26.582250747 },
  "crs": "EPSG:4546",
  "corners": {
    "sw": [109.621507944, 26.542022535],
    "se": [109.721477524, 26.542954345],
    "ne": [109.721041336, 26.582250747],
    "nw": [109.621037675, 26.581317344]
  },
  "nodata": -9999
}
```

- **投影坐标**：EPSG:4546（CGCS2000 / 3-degree Gauss-Kruger CM 111E），proj4 串见 `extract.json`：
  `+proj=tmerc +lat_0=0 +lon_0=111 +k=1 +x_0=500000 +y_0=0 +ellps=GRS80 +units=m +no_defs`
- 网格：1993 列 × 871 行，像元 5 m，左下角（xllcorner/yllcorner）= (362620, 2937625)
- 世界坐标 **WGS84 经纬度**：`bbox` 和 `corners` 都是经纬度；`corners` 是投影矩形四角映射后的四个真实角点（可能是斜的四边形），前端优先用 `corners`，缺失时用 `bbox` 构造
- **像元方向**：LERC 中 **第 0 行在北（上）**，行号向南递增；列号自西向东。已用 `extract.json` 站点 `grid.row=118, col=1443` 与 `H_chunk000` 第 0 波段对照验证：`p[118*1993+1443] = 0.5`（与 extract `t=0, H=0.5` 一致），翻转行号后为 `-9999`
- **无效值**：`nodata = -9999`（干区/域外，稀疏存储）

### 3.2 `meta.json`

顶层字段（0.5P 实测）：

| 字段 | 示例 | 含义 |
|---|---|---|
| `format` | `"lerc"` | 栅格编码格式 |
| `variables` | `["H","Vel","U","V","Z"]` | 变量列表 |
| `chunkSize` | `20` | 每个 chunk **最多** 20 个时间帧（= 20 个 band） |
| `grid` | `{width, height, cellsize, origin}` | 栅格尺寸、像元大小、左下角投影坐标 |
| `bbox` | `{west, south, east, north}` | 经纬度包围盒 |
| `corners` | `{sw, se, ne, nw}` | 四角经纬度（精确贴合网格） |
| `nodata` | `-9999` | 无效值 |
| `crs` | `"EPSG:4546"` | 投影坐标系 |
| `ranges` | 每变量 `{min, max, p95, p97?, p99?}` + `speed` | 值域与分位数，用于色阶 |
| `quantiles` | `{frames95[], frames97[], frames99[]}` | 每帧分位数（前端未直接用） |
| `times` | 145 个**字符串**秒值 `["0.00","300.11",…,"43200.00"]` | 全时间帧列表 |
| `chunks` | 40 项 `{variable, index, file, bandTimes[20], bands}` | chunk 清单与每帧时间 |
| `fence` | `{file:"fence.bin", format:"float32", count:516, grid:{300,131}, bbox:{u0:0,v0:0,u1:1,v1:1}}` | 粒子有效流区三角形 |
| `mask` | `{file:"mask.png", format:"l8", grid:{1200,524}}` | 掩膜图（前端未用） |
| `points` | `{source:"jmz.json", count:312, dir:"points", filePattern:"{t}.csv", times[…], ids:"points/points.json"}` | 监测点 CSV 清单（前端未用） |

`ranges`（0.5P 实测）：

```json
{
  "H":   { "min": 0,            "max": 23.88,  "p95": 16.23 },
  "Vel": { "min": 0,            "max": 15.82,  "p95": 3.70 },
  "Z":   { "min": 286.55,       "max": 325.18, "p95": 315.40 },
  "U":   { "min": -4.35,        "max": 9.71 },
  "V":   { "min": -15.81,       "max": 8.85 },
  "speed": { "min": 0.001, "max": 4.77, "p95": 3.71, "p97": 4.13, "p99": 4.77 }
}
```

`chunks` 单项示例：

```json
{
  "variable": "H", "index": 0, "file": "lerc/H_chunk000.lerc",
  "bandTimes": ["0.00", "300.11", "600.04", "…（20 个）", "5700.03"],
  "bands": 20
}
```

- `chunks[].bandTimes` = 该 chunk 里每个 band（帧）对应的时间（秒，字符串）
- 帧的全局顺序 = 同一变量按 `index` 升序 → 每个 chunk 内按 `bandTimes` 顺序展开
- 每帧时间间隔约 300 s（5 min），首帧 `0.00`，末帧 `43200.00`

### 3.3 LERC 栅格文件（`lerc/*.lerc`）

- **格式**：LERC（Limited Error Raster Compression，Esri 开源），**多波段**数据
- 每个文件 = 一个变量的连续若干时间帧，作为 LERC 的多个 band 存储
- 实测 `H_chunk000.lerc` 解码结果：
  - `width=1993`, `height=871`, `pixels.length=20`（20 个 band）
  - 每个 band 为 `Float32Array`（1993×871 = 1,735,903 个 float）
  - 无 mask（`mask=null`, `bandMasks=null`）
  - 第 0 波段有效像元 40,351 个，其余为 `-9999`
- 单文件约 4–7 MB，0.5P 的 `lerc/` 目录约 175 MB
- 原始数据量：5 变量 × 145 帧 × 1993 × 871 × 4 B ≈ 5.0 GB → LERC 压缩后 ~175 MB（稀疏 + 压缩）

物理量单位：`H` 水深 m，`Z` 水位高程 m，`Vel` 流速 m/s，`U`/`V` 分别为 x/y 方向流速 m/s。

### 3.4 `extract.json`（站点 / 断面 / 淹没面积统计）

顶层结构：

```json
{
  "meta": {
    "scenario": "output",
    "crs": "CGCS2000 / 3-degree Gauss-Kruger CM 111E",
    "proj4": "+proj=tmerc +lat_0=0 +lon_0=111 +k=1 +x_0=500000 +y_0=0 +ellps=GRS80 +units=m +no_defs",
    "grid": { "ncols": 1993, "nrows": 871, "xllcorner": 362620, "yllcorner": 2937625, "cellsize": 5 },
    "n_frames": 145, "time_start_s": 0, "time_end_s": 43200,
    "inundation_threshold_m": 0.05, "section_step_m": 2.5,
    "inflow_peak": { "t_s": 25200, "Q_m3s": 7990 },
    "note": "峰值时刻为「已计算时段内」的最大值发生时刻…"
  },
  "points": [
    {
      "id": "水位点",
      "name": "渠水异溪河交汇处",
      "type": "point",
      "geometry": { "type": "Point", "coordinates": [369837.194, 2941387.799] },
      "wgs84": { "type": "Point", "coordinates": [109.693525912, 26.576656851] },
      "grid": { "col": 1443, "row": 118 },
      "series": [
        { "t": 0, "Z": 293.8, "H": 0.5, "Vel": 0 },
        { "t": 300.11, "Z": null, "H": null, "Vel": null },
        "…",
        { "t": 43200, "Z": 307.6667, "H": 14.3667, "Vel": 0.7702 }
      ],
      "peak": { "Z_max": 308.1112, "t_Zmax": 25800.06, "H_max": 14.8112, "t_Hmax": 25800.06 }
    }
  ],
  "sections": [
    {
      "id": "YX_1", "name": "异溪河断面", "type": "section", "length_m": 64.4,
      "geometry": { "type": "LineString", "coordinates": [[…],[…]] },
      "wgs84": { … },
      "series": [ { "t": 0, "Z": 294.5821, "H": … }, … ]
    }
  ],
  "inundation": {
    "threshold_m": 0.05,
    "series": [ { "t": 0, "area_km2": 1.008775 }, … ]
  }
}
```

- `points[]` 是**水位站点**：150+ 个时间样本的 `Z/H/Vel`，无水时刻为 `null`
- `sections[]` 是**断面**（0.5P 实测 2 条）
- `inundation.series` 是各时刻淹没面积（km²，145 项）
- `geometry` 用 EPSG:4546 投影米坐标，`wgs84` 用经纬度
- **前端只用 `points[].series` 和 `wgs84`**（`extract-stations.ts`），`sections`/`inundation`/`peak` 目前未使用

### 3.5 `fence.bin`（粒子流有效区三角形）

- 纯二进制、小端 `Float32` 数组
- 每个三角形 6 个 float：`[u1,v1, u2,v2, u3,v3]`，归一化 UV（相对整个数据范围 `[0,1]`）
- 实测：516 个三角形 = 3096 floats = 12384 bytes（`meta.fence.count * 6 * 4`）
- 首三角形：`(0.7100, 0.3817) (0.7567, 0.3817) (0.7567, 0.8931)`
- 用途：粒子模式中把粒子出生/重生限制在「有效流区」（河道/水体）内；`particle-sim.ts` 的 `cullFence()` 会按当前可视域裁剪这批三角形，GPU 侧按面积加权随机在三角形内取点重生
- 读取校验：`fence.ts` 要求文件字节数严格等于 `meta.fence.count * 6 * 4`，否则返回 null（退化为按 U/V 速度阈值找有效单元）

### 3.6 其它辅助文件（前端 **不使用**）

| 文件 | 格式 | 说明 |
|---|---|---|
| `mask.png` | PNG 1200×524 8 位灰度(png `l8`) | 全域掩膜；`meta.mask` 仅描述，应用代码不读；数据自带 `viewer.html` 使用 |
| `points/points.json` | JSON `[{id, lon, lat, inGrid}]` | 312 个监测点（`jmz001`…） |
| `points/{t}.csv` | CSV（带 BOM）`id,H,U,V,Vel,Z` | 每个时间戳一个文件，145 个；每行一个监测点，空值表示无水；前端应用不读 |
| `viewer.html` | 单页 HTML | 数据包自带调试预览页（独立实现，读 meta.json/lerc/fence.bin/mask.png/points），不是本项目组件 |
| `COMPLETED.json` | JSON | 管线完成标记（job_id、scenario、时间、目录） |

---

## 4. 读取流程（代码级）

### 4.1 总链路

```
index.vue (挂载)
  ├─ 地形:   CesiumTerrainProvider.fromUrl(`${VITE_APP_GISDATA}/jz/dem`)
  ├─ 倾斜摄影: Cesium3DTileset.fromUrl(`${VITE_APP_GISDATA}/jz/3dtiles/tileset.json`)
  ├─ 深链:   #/cesiumLast/Water/twoWater?t=秒   → 初始时刻
  └─ buildLayer()
        ├─ 标量模式 → TimeSeriesLayer.create()  → fetch meta.json → 按变量建帧表
        │                                         → 按需 fetch lerc/H_chunkNNN.lerc → Worker 解码
        │                                         → 浮点纹理 + 材质(着色器) → Cesium Primitive
        ├─ 粒子模式 → ParticleFlowLayer.create() → fetch meta.json / fence.bin
        │                                         → ParticleSim(WebGL2) + U/V LERC 帧 → 粒子画布纹理
        └─ 水位站点 → ExtractStations.create()   → fetch extract.json → Billboard + Label
```

数据根 URL 在代码里统一拼接（`time-series-layer.ts:146`、`particle-flow-layer.ts:113`、`extract-stations.ts:55`）：

```ts
`${import.meta.env.VITE_APP_GISDATA}/jz/model/${opts.dataDir}/`
```

- staging：`https://gnss.dashuiyun.cn/gisdata/jz/model/0.5P/`
- development（.env.development）：`/gisdata-api/jz/model/0.5P/`（经 vite proxy 到内网）
- production：`/gisdata1/jz/model/0.5P/`

### 4.2 `meta.json` → 帧表

`TimeSeriesLayer.buildFrames()`（`time-series-layer.ts:176`）与 `ParticleFlowLayer.buildFrames()`（`particle-flow-layer.ts:257`）：

1. 过滤 `meta.chunks` 中 `variable` 等于当前变量的项，按 `index` 升序
2. 对每个 chunk 的每个 band `b`（0..bands-1）生成一帧：
   `{ t: bandTimes[b], chunkFile: c.file, band: b, globalIdx: g++ }`
3. `times = frames.map(f => f.t)`（**注意：是字符串数组**，参与数值比较时靠 JS 隐式转数）
4. Z 帧表 `framesZ` 单独建：若 Z 的时间轴与显示变量不一致，则建 `t → zGidx` 映射兜底，命中率不足一半则视为无 Z

### 4.3 标量模式（H / Z / Vel）— `TimeSeriesLayer`

关键代码位置：`lib/time-series-layer.ts`

1. **创建纹理与材质**（`buildPrimitive` L232）：
   - 两张 `width×height` 单通道浮点纹理 `slot0/slot1`（`PixelFormat.RED` + `PixelDatatype.FLOAT`，采样 NEAREST）
   - Cesium `Material` 类型 `TimeSeriesFlood`，uniforms：`u_tex0/u_tex1`（两帧）、`u_blend`（0~1 插值）、`u_min/u_max`（色阶）、`u_alpha`（透明度）、`u_texSize`
   - 材质 shader（`FABRIC` L40）：
     - `ts_sample()`：手动双线性采样，**跳过 nodata（-9999）**，仅对有效四邻域按距离加权（避免原生 LINEAR 把 -9999 插出垃圾）
     - 两帧都无效 → 透明；`v = mix(v0或0, v1或0, u_blend)`（干湿边界把 nodata 当 0）
     - `v < u_min + 0.01` → 透明（无水）
     - 归一化 `k=(v-u_min)/(u_max-u_min)` → 5 段色带：深蓝 → 青蓝 → 绿 → 黄 → 红
2. **时间推进**（`setTime` L438）：
   - `if (t <= 600) t = 0`（首段数据异常，特殊处理，见 §5）
   - 钳制到 `[times[0], times[last]]`，线性查找当前帧对 `(i, j=i+1)` 与 `blend=(t-t_i)/(t_j-t_i)`
   - 同一帧对内只更新 `u_blend`；同一帧对不重复加载
   - 帧对切换 → `ensurePair(i, j)`：`ensureFrame` 取两帧；同时取 Z 帧；完成后 `packInto(slot0, fi)`、`packInto(slot1, fj)`；更新 Z 水面网格；预取下一 chunk（`prefetchNext`）
3. **LERC 加载与解码**（`decodeChunk` L333）：
   - `fetch(base + chunkFile)` → `arrayBuffer()`
   - `postMessage({taskId, bytes}, [bytes])` 给 `lerc.worker.ts`（转移所有权，零拷贝）
   - worker 内 `Lerc.decode(bytes)` → `{width, height, pixels: Float32Array[], mask, bandMasks}`
   - 若 `mask[i] === 0`（或 `bandMasks[k-1][i]===0`）→ 写入 `meta.nodata`
   - 同一 chunk 只解码一次：`chunksDecoded` 集合 + `chunkInflight` 去重
   - 帧缓存 LRU `FRAME_CAP = 60` 帧
4. **水面几何**（`updateZGrid` L409 + `rebuildPrimitive` L275）：
   - 有 Z 水位数据：按当前帧对 `zi/zj` 与 `blend` 混合采样，生成全域名降采样水面高程网格 `zGrid`（最长边 `Z_GRID_MAX_SIDE=128`）
     - `sampleZValid()`（`geo.ts:136`）：4 邻域双线性、跳过无效值、越界检查（`lo = nodata+1`，并在 `ranges.Z` 的 `min-1e-3 ~ max+1e-3` 内）
     - 无效点兜底高度 `fb=302`，最终高程下限钳制 `295.8`（防止 -9999 深坑/异常低值）
   - 无 Z 时：`getHeightGrid()` 用 Cesium `sampleTerrainMostDetailed` 采样地形（300×129 缓存网格）
   - 两者都没有 → 平面四边形 `quadGeometry`
   - `terrainGridGeometry()`（`geo.ts:162`）生成带 `st` 的三角网 → `Cesium.Primitive` + `MaterialAppearance(translucent, flat)`
   - 每帧对切换且 `blend` 变化 ≥ `Z_BLEND_EPS=0.05` 才重建水面几何（节流）
5. **色阶范围**（`index.vue:334`）：
   - `min = ranges[variable].min`（H/Vel 为 0），`max = ranges[variable].p95 ?? max`
   - 图层内 `setDisplayRange(min, p95)`；图例显示 `Math.round(min)` ~ `Math.round(p95)`
   - 纹理默认 `flipY=true`（`TimeSeriesLayer.flipY` 默认 `opts.flipY ?? true`），直接以 `st` 采样且方向正确；Z 在 CPU 侧用 `flipV()`（`time-series-layer.ts:392`）翻转后行号 ∝ v
6. **相机**：`flyTo()`（L530）飞到 `bbox` 中心，高 12000 m，俯视 `pitch=-90°`

### 4.4 粒子模式（UV）— `ParticleFlowLayer` + `ParticleSim`

关键代码位置：`lib/particle-flow-layer.ts`、`lib/particle-sim.ts`

1. **创建**（`ParticleFlowLayer.create` L124）：
   - 读 `meta.json`，`ParticleSim(width, height, count)`；`count` 默认 262144 → `posDim = √count = 512`，位置纹理 512×512 RGBA32F（x, y, age, seed）
   - 需要 WebGL2 + `EXT_color_buffer_float`；`OES_texture_float_linear` 缺失时降级 NEAREST
   - 读 `fence.bin`（`loadFence`）→ `sim.setFenceTriangles(tris)`，预计算每个三角形面积
   - `buildFrames` 建 `framesU/framesV/framesZ`；`times = framesU.map(f=>f.t)`
2. **时间推进**（`setTime` L596）：
   - 与标量相同：定位帧对 `(i,j)` + `blend`
   - `ensurePair`（L616）：并发取 `U[i], U[j], V[i], V[j], Z[gzi], Z[gzj]`（`getFrame` 命中缓存直接返回，否则 `decodeChunk`）
   - 每帧 `flipV` 后 `sim.uploadField("u0"|"u1"|"v0"|"v1", frame)`（R32F 全场纹理）
   - 有 fence：`sim.cullFence()` 按当前可视域裁剪三角形；无 fence：`flowCellsOf` 找 `|u|≥minSpeed || |v|≥minSpeed` 的像元 → 随机 UV 播种
   - `updateZGrid()` 生成水面高程网格（同标量，`Z_GRID_MAX_SIDE=128`、兜底 `302`、下限 `295.8`、`t<=600` 强制 0）
   - `prefetchNext` 预取下一帧 chunk
3. **GPU 模拟**（`particle-sim.ts`）：
   - 着色器：`progAdvect`（推进，ping-pong FBO）、`progFade`（拖尾擦除）、`progPoint`（按速度着色画点）
   - `step(dt)`：
     - 读当前位置纹理 → 在采样点处对 `u0/u1`、`v0/v1` 按 `blend` 混合得到 (u,v)
     - 屏幕速度恒定：`pos += (vec2(u,v) * u_advPerFrame + jitter) / canvasWH * (dt*60)`，`u_advPerFrame = advect * 0.4`
     - 出界 / `speed < dropRate*(0.5+w)` / `age > life` → 重生：有 fence 用 `fenceReseed()`（前缀和二分 + 三角形内均匀采样）；否则回退 `seedTex`
     - 拖尾：`fade`（1-fade 的透明黑覆写，保留 `fade` 比例旧轨迹）
     - 点绘制：`cmap(speed/speedMax)` 5 段色带，`smoothstep(0.01, 0.08, k)` 控制慢速显现；`minSpeed` 以下视为 0 不渲染（幽灵消隐）
     - 混合模式 `normal`（默认）/ `add` / `alpha`
   - 参数默认（`index.vue:90`）：`advect=2.5, fade=0.93, life=6, dropRate=0.02, brightness=1.0, pointSize=1.0, blendMode="normal", count=262144, followView=true, opacity=0.5`
4. **画布 → Cesium 贴图**（`startLoop` L537）：
   - 每帧 `scene.preRender`：`updateView(now)` → `sim.step(dt)` → `trailTex.copyFrom({source: sim.canvas})` → `generateMipmap()`
   - `updateView` 每 150 ms 检查一次：`computeView()` 通过地形射线采样（`globe.pick` 6×3 网格）或相机视锥矩形求可视 UV 范围（pad 5%），换算目标画布尺寸（[96, 4096]，含 DPR 与 1.1 超采样），变化超阈值才 `applyView`（resize + cullFence + 重建几何）
   - 几何：`terrainGridGeometry(corners, zGrid|heightGrid, x0,y0,x1,y1, st=(u-x0)/(x1-x0)…)`，`Material` 类型 `ParticleFlow`：`diffuse = canvas.rgb`，`alpha = canvas.a * u_alpha`
5. **速度色阶**：`speedMax = ranges.speed.p95 ?? 2.5`（`index.vue:321`），`displayMin = ranges.speed.min ?? 0`
6. **fence 调试**：`showFenceOverlay` 用 `PolylineCollection` 画全部三角形（灰）与当前裁剪的三角形（橙）；鹰眼图 `drawMinimap()`（每 100 ms）画原始范围/可视域/相机位置

### 4.5 水位站点 — `ExtractStations`

`lib/extract-stations.ts`：

1. `create()`：`fetch(base + "extract.json")` → `json.points` → `addPoints()`
2. 每个站点：
   - `billboard` 图标（`iconTypes["wzReservoir"]["2d"][1]`，`scale 0.4`，贴地 `CLAMP_TO_GROUND`，`disableDepthTestDistance=∞` 保证不被地形遮挡）
   - `label` 实时水位（图标上方 `yOffset -24`），文本由 `setTime` 刷新
3. `setTime(t)`：逐站用游标（时间回拖/前进只移动相邻区间）在 `series` 上线性插值 `Z`：
   - 两端钳制；`a.Z` 或 `b.Z` 为 `null`（无水）→ 取非空一侧
   - 显示 `${v.toFixed(2)} m`
4. 只在工况变化时重建（`index.vue` `syncStations`），切换显示类型不重建

### 4.6 时间轴与播放

- `ybPanl.vue` 面板时间单位是**毫秒（相对数据起点）**；`baseTs = 当天 0 点` 仅作 `timeOffset` 把显示日期校准到当天
- 数据时间 `t` 单位**秒**：`toPanelTime(sec)=Math.round(sec*1000)`，`toLayerTime(ms)=ms/1000`（`index.vue:119-125`）
- `updateTime()` 是唯一入口：钳制到 `[startT, duration]` 后同时下发给标量/粒子层和站点层
- 播放节奏（`index.vue:51-52`）：`PLAY_BACK_2D = {advanceMs: 60000, baseIntervalMs: 200}` → 每 200 ms 推进 1 分钟数据；卸载时恢复默认
- 时间范围：`startTime = toPanelTime(startT)`，`duration = times[last]`；面板小时数向上取整
- 深链：`#/cesiumLast/Water/twoWater?t=12000` 初始定位到 12000 秒
- 切换工况/模式/粒子数：保存相机 → 销毁旧层 → 重建 → 恢复相机（首次 `flyTo`）；加载中 `building` 防重入

### 4.7 UI / 其它

- lil-gui（`index.vue:488`）：工况、类型、透明度、倾斜摄影开关、定位/打印相机、粒子参数（混合模式/粒子数/推进/拖尾/亮度/大小/寿命/回收流速/跟随视口/fence 调试/重置）
- 图例（右下）：
  - 标量：标题为变量单位（水深 m / 水位 m / 流速 m/s），色带 CSS 渐变 `#002166 → #008cd9 → #33bf4c → #f2d933 → #d91a1a`，数值为 `displayMax`（顶）/ `displayMin`（底）
  - 粒子：标题「流速 m/s」，上=`displayMax.toFixed(2)`（p95），下=`displayMin`
- 信息读数：`frames` 总帧数、`chunks` 当前变量分块数、`hint` 说明
- 倾斜摄影：`/jz/3dtiles/tileset.json`（默认开启）
- 卸载：销毁 gui/图层/站点，恢复 `document.documentElement.style.fontSize`，恢复 `setYbTime` 默认值

---

## 5. 特殊处理与已知数据问题

| 位置 | 处理 | 说明 |
|---|---|---|
| `time-series-layer.ts:440`、`particle-flow-layer.ts:598` | `if (t <= 600) t = 0` | 前 600 s 的帧（第 2 帧 300.11 s）被并入第 0 帧显示 |
| `Z_FORCE_ZERO_T = 600`（两处） | `updateZGrid` 中 `forceZero=true` → 采样值取 0（再被下限钳到 295.8） | t=600 的 Z 水位数据异常，水面高程统一按 0 水位处理 |
| `zGrid` 兜底 `fb = 302`、下限 `295.8` | 无效点/干区用 302，最终高程 `max(temp, 295.8)` | 防止 -9999 深坑与异常低水位 |
| 标量 shader `VALID_MIN = -9000.0` | `val > -9000` 视为有效 | 给 -9999 留余量，量化抖动不影响 |
| `sampleZValid` | 只接受 `val > nodata+1` 且落在 `ranges.Z.min-1e-3 ~ max+1e-3` | 防 LERC 解码漂移 |
| `mask` 处理（`time-series-layer.ts:347`） | `mask[i]===0` → 写 `meta.nodata` | LERC 有 mask 时生效（当前数据 `mask=null`） |
| 帧缓存 | 标量 `FRAME_CAP=60` 帧；粒子 `FRAME_CAP=50` 帧 | LRU 淘汰 |
| 无 fence 回退 | 用 U/V 速度阈值 `minSpeed` 找有效单元播种 | fence.bin 缺失/校验失败时 |
| 无 Z 回退 | 地形采样 `getHeightGrid`（300×129）；再无 → 平面 quad | 兼容旧工况 |
| 0.5P 目录名 | 磁盘为 `0.5p`（小写），代码请求 `0.5P` | 仅 Windows 大小写不敏感可用；迁 Linux 需改名 |
| times 类型 | `meta.json` 里是字符串，JS 比较时隐式转数值 | 不要按字符串排序/做减法而不转 `Number` |
| `0.2P` | 37 帧 / 6 h / 无 `COMPLETED.json` | 未完成、未接入 UI，不要当完整工况用 |
| hash 目录 | 与 `0.5P/1P/2P/5P/0.2P` 同一 job 的副本 | 可清理；前端不访问 |

---

## 6. 请求 URL 清单（以 staging 线上为例）

```
GET https://gnss.dashuiyun.cn/gisdata/jz/model/0.5P/meta.json
GET https://gnss.dashuiyun.cn/gisdata/jz/model/0.5P/extract.json
GET https://gnss.dashuiyun.cn/gisdata/jz/model/0.5P/fence.bin
GET https://gnss.dashuiyun.cn/gisdata/jz/model/0.5P/lerc/H_chunk000.lerc   （按需，按帧对/预取）
GET https://gnss.dashuiyun.cn/gisdata/jz/model/0.5P/lerc/Vel_chunk000.lerc
GET https://gnss.dashuiyun.cn/gisdata/jz/model/0.5P/lerc/Z_chunk000.lerc
GET https://gnss.dashuiyun.cn/gisdata/jz/model/0.5P/lerc/U_chunk000.lerc
GET https://gnss.dashuiyun.cn/gisdata/jz/model/0.5P/lerc/V_chunk000.lerc
GET https://gnss.dashuiyun.cn/gisdata/jz/3dtiles/tileset.json               （倾斜摄影）
GET https://gnss.dashuiyun.cn/gisdata/jz/dem/...                             （地形 CesiumTerrainProvider）
```

> 只有 `meta.json` / `extract.json` / `fence.bin` 是进入页面就请求的；LERC 是按当前时间帧对按需加载 + 预取下一块。
> `mask.png`、`points/*`、`viewer.html`、`COMPLETED.json` 前端应用不会请求。

---

## 7. 文件 ↔ 代码对照表

| 数据文件 | 读取方 | 关键函数 |
|---|---|---|
| `meta.json` | `TimeSeriesLayer` / `ParticleFlowLayer` | `create()` → `buildFrames()` / `buildZFrames()` |
| `lerc/*.lerc` | `decodeChunk()` → `lerc.worker.ts` | `Lerc.decode()` → `pixels[]` |
| `extract.json` | `ExtractStations` | `create()` / `addPoints()` / `sampleZ()` |
| `fence.bin` | `fence.ts` → `ParticleSim.setFenceTriangles` | `loadFence()` / `cullFence()` |
| `mask.png` | —（未使用） | — |
| `points/*.csv`、`points.json` | —（未使用） | — |
| `viewer.html` | —（非应用） | — |
| `COMPLETED.json` | —（管线标记） | — |

---

## 8. 一句话总结

服务端按**「工况 → 变量 + chunk」**存放 LERC 多波段栅格（每 chunk 20 个时间帧，Float32，行 0 在北，nodata=-9999），由 `meta.json` 描述网格/时间/色阶；前端进入模块后先拉 `meta.json` 建立帧表，再随时间轴按帧对加载对应 LERC chunk，在 Web Worker 中解码为 `Float32Array`，标量模式把相邻两帧上传 GPU 做插值着色、粒子模式把 U/V 流场送入 WebGL2 粒子模拟（fence.bin 限定有效流区），`extract.json` 提供水位站点实时标注。
