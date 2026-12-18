# 110901.nc → twoWater 格式 转换可行性分析

> 分析日期：2026-12-17
> 源文件：`D:\project\largeWaterCloud\cz-slf3.0\cz-slf-file\NC\HydrodynamicModel2\110901.nc`（533 MB，NetCDF4）
> 目标格式：twoWater 模块数据格式（详见同目录 [README.md](./README.md)）
> 参考系统：`D:\code-liukun\cz-slf-admin-2.0`（cz-slf 后端 NC 解析 + cz-fixed 三角网渲染实现）

---

## 0. 结论摘要（先看这里）

**技术上可行 ✅**，但源数据是**非结构三角网格**，目标格式是**结构化规则栅格**，中间必须加一步**栅格化（重采样）**。除此之外数据本身完整、无格式硬伤。

关键结论：

1. **数据量级合适**：176 个时间帧 × 185,741 个顶点 × 4 个物理量，网格分辨率约 5 m，恰好和现有 twoWater 的 `cellsize=5` 对齐；按 5 m 规则网格重采样为 **386×767 ≈ 29.6 万像元**，比现有 jz 数据的 1993×871 小一个量级，性能与体积都不是问题。
2. **CRS 可确定**：顶点为投影米坐标，经 `cz-fixed` 前端代码（`proj4('EPSG:4547','EPSG:4326', …)`）及经纬度反算（约 113.02°E–113.04°E, 25.79°N–25.82°N，郴州）确认是 **EPSG:4547**（CGCS2000 / 3° 高斯-克吕格 CM 114E）。
3. **字段可直接映射**：`water_depth→H`、`water_surface→Z`、`vx_values→U`、`vy_values→V`，`Vel = sqrt(U²+V²)` 计算补齐；`NaN`（干区）映射为 `-9999`（nodata）。
4. **必须先做的前端改造**（否则数据对了画面也错）：twoWater 里有 5 处 **jz 专用硬编码**——Z 水面高程下限 `295.8`、兜底 `302`、`t<=600` 特判、数据路径 `/jz/model/...`、工况列表 `["0.5P","1P","2P","5P"]`。本数据 Z 水位只有 **145–159 m**，若保留 `295.8` 下限，整个水面会被抬到 295.8 m，**必须参数化/删除**。
5. **LERC 编码有版本坑（已实测）**：现有 jz 的 `.lerc` 是 **Lerc2 v2 的 20 个单波段 blob 顺序拼接**；Python `lerc` 4.0.1 编码产出的是 **Lerc2 v6 多波段单 blob**。项目当前 `lerc@2.0.0` 解码 v6 得到乱码；升级到 `lerc@4.3.2`（WASM，需 `await Lerc.load()`）后**能正确解码 v6，也兼容旧的 jz v2 文件**（已实测）。两条路：升级前端解码库（推荐，改动约 10 行），或找到能输出 v2 的编码器（未验证成功）。
6. **工作量估算**：转换脚本 1–2 天（含统计/编码/校验），前端参数化 + lerc 升级 0.5–1 天，可选 fence/extract 0.5 天；合计 **2–4 人日**。

---

## 1. 源数据实测画像（110901.nc）

### 1.1 文件与维度

| 项 | 值 |
|---|---|
| 文件格式 | NetCDF4 (`ds.file_format == "NETCDF4"`) |
| 文件大小 | 533,440,328 B（约 509 MB） |
| 维度 | `time=176`，`vertices=185741`，`triangles=369537`，`tri_point=3` |
| 全局属性 | 无（空 attrs） |

| 变量 | dtype | 维度 | 含义（依据同仓库 Java `NCFileHelper` 注释与数值量纲） | 备注 |
|---|---|---|---|---|
| `vertices` | float64 | `(vertices, 3)` | 顶点坐标 `(x, y, z)`，单位 m；**z 全为 0.0** | 网格无地形高程 |
| `triangles` | int32 | `(triangles, 3)` | 三角形顶点索引，**0-based**（min 0, max 185740） | 369,537 个三角形 |
| `label` | int32 | `(triangles,)` | 地块属性（Java 注释：0=城市地表，1=河道） | **实测全为 0** |
| `time_stamp` | str | `(time,)` | 时间戳字符串 `ddMMMyyyy HH:mm:ss` | 176 个，逐小时 |
| `water_surface` | float32 | `(time, vertices)` | 水位（水面高程），m | 干区为 NaN |
| `water_depth` | float32 | `(time, vertices)` | 水深，m | 干区为 NaN |
| `vx_values` | float32 | `(time, vertices)` | x 方向流速，m/s | 干区为 NaN |
| `vy_values` | float32 | `(time, vertices)` | y 方向流速，m/s | 干区为 NaN |

> 对照：`D:/code-liukun/cz-slf-admin-2.0/code/cz-slf-management/slf-business/src/main/java/com/dsy/prolusion/helper/NCFileHelper.java` 中 `parseModel2DataInfo()` 正是按这 5 个字段名读取的，与实测一致。

### 1.2 时间轴（实测）

- 第 1 帧：`01JUL2006 00:00:00`
- 最后 1 帧：`08JUL2006 07:00:00`
- 共 **176 帧**，**间隔 1 小时**（相对秒：`0, 3600, 7200, …, 630000`）
- **第 0–38 帧（7/1 00:00 → 7/2 14:00）全部为 NaN**（未涨水/无输出）
- 首个有数据的帧：**第 39 帧 `02JUL2006 15:00:00`**（202 个湿顶点）
- 湿顶点数峰值：**第 52 帧 `03JUL2006 04:00:00`**，**9,634** 个湿顶点
- 第 ~76 帧以后稳定在 **~795 个湿顶点**（常态河道基流）
- 共 137 帧有数据（39–175）

### 1.3 网格与坐标（实测）

- 顶点 bbox（EPSG:4547 投影米）：
  - x: `402091.86 ~ 404017.89`（宽 1,926.0 m）
  - y: `2853913.3 ~ 2857744.8`（高 3,831.5 m）
- **网格分辨率**：抽样 20,000 个三角形统计边长——中位数 **4.98 m**（p10 4.96 / p90 4.99），三角形面积中位数 **10.7 m²**（范围 5.5–15.5 m²）
- 三角网总面积 3.954 km²；bbox 面积 7.380 km² → 网格只覆盖 bbox 的 **约 54%**（河道走廊形状，其余为空洞/域外，栅格化后应为 nodata）
- 坐标系：**EPSG:4547**（CGCS2000 / 3-degree Gauss-Kruger CM 114E）
  - 证据 1：`cz-fixed` 前端 `triangleGrid/index.vue` 直接写 `proj4('EPSG:4547', 'EPSG:4326', item)` 转换 `vertices`
  - 证据 2：用 pyproj 反算 `(402091.86, 2853913.3)` → `(113.02383°E, 25.78983°N)`，落在郴州（项目代号 cz）
- 湿区 bbox（任意帧有值的顶点）：x `402108.8–403826.6`（1718 m），y `2854071.0–2857521.3`（3450 m）
- `label` 全 0：文件里没有区分河道/地表的信息（Java 注释中的 1 未出现）

### 1.4 物理量范围（全 176 帧、全部有效值精确统计）

| 量 | n（有效值） | min | max | p95 | p97 | p99 |
|---|---|---|---|---|---|---|
| H 水深 (m) | 258,808 | 0.0100 | 3.3184 | 1.5944 | 1.8213 | 2.2012 |
| Z 水位 (m) | 258,808 | 145.4424 | 159.1676 | 155.4793 | 155.7785 | 157.6621 |
| U (m/s) | 258,808 | -2.5355 | 1.4607 | 0.5042 | 0.6154 | 0.7949 |
| V (m/s) | 258,808 | -2.2151 | 2.2533 | 1.3523 | 1.5574 | 1.8390 |
| speed=√(U²+V²) | 258,808 | 0.0000 | 2.9033 | 1.5473 | 1.7344 | 2.0145 |

- **空值语义**：湿节点 = 4 个量都有限；干节点 = NaN。H 最小有效值 0.0100 m（对应 1 cm 淹没阈值），与「NaN=无水」的语义一致
- 未发现 `-9999` 或其它 sentinel，只能是 NaN
- `water_surface` 是**绝对高程**（145–159 m），与 jz 的 Z 语义一致（jz 为 286–325 m）

### 1.5 同目录其它文件（上下文）

- `110901.nc ~ 110914.nc`、`314.nc`、`315.nc`：同网格、同变量，仅时间戳/帧数不同（如 110902 为 2024 年数据 144 帧，314.nc 65 帧）
- `NC/202611/06年/triangular_mesh_demo.nc` 与 `110901.nc` **字节完全一致**（`cmp` 验证）；`20年一遇/triangular_mesh_demo.nc` 与 `110902.nc` 一致 → 202611 目录是同一批数据的场景命名副本；`110901` 这类名字是 cz-slf 系统的 `planId`
- `NC/202611/20年一遇/outputDataSet1D.nc`（108 KB）：1D 断面结果 `Flow`、`Water Surface`，维度 `time=144, num_section=78`，可用于生成 `extract.json` 的 sections（可选）
- `NC/section.json`（630 KB）：断面剖面数据，与 twoWater 无直接关系

---

## 2. 目标格式要求回顾（twoWater）

详见 [README.md](./README.md)。转换产物必须满足前端读取逻辑：

| 文件 | 必需性 | 前端如何使用 |
|---|---|---|
| `meta.json` | **必需** | 读 `grid`/`bbox`/`corners`/`ranges`/`chunks`/`nodata` 等；`times` 实际由 `chunks[].bandTimes` 展开得到 |
| `lerc/<Var>_chunkNNN.lerc` | **必需** | 每个文件 = 若干时间帧的多波段 LERC；`Lerc.decode()` 后 `pixels` 是每帧一个 `Float32Array(width*height)`；`<Var>` 实际取值：`H`、`Z`、`Vel`、`U`、`V` |
| `fence.bin` | 可选 | 粒子模式出生/重生区域（三角网 UV 坐标）；缺失时自动退回「U/V 速度阈值找流区」，仍可工作但边界较粗 |
| `extract.json` | 可选 | 水位站点（图标+数值）；缺失时 `syncStations` catch 后仅 `console.error`，不阻塞主图层 |
| `mask.png` / `points/*` | 前端不使用 | 可省略 |

前端关键约定（栅格化时必须遵守）：

1. **像元方向**：`row 0 = 北`（顶行），行号向南递增、列号自西向东（已用 jz 数据与 `extract.json` 站点交叉验证）
2. **nodata = `-9999`**
3. **`meta.grid`**：`{ width, height, cellsize, origin:[xll, yll] }`，其中 `origin` 是左下角投影坐标
4. **`meta.corners`**：四角 `{sw,se,ne,nw}` 为 **WGS84 经纬度**，前端 `uvToGeo()` 按双线性在四角间映射到经纬度（渲染几何就是这 4 个角点划出的曲面）
5. **`meta.chunks[].bandTimes`**：每个 chunk 的每个波段对应的时间（秒，字符串），chunk 内波段顺序即帧顺序
6. 颜色范围：标量取 `ranges[variable].min` 与 `p95 ?? max`；粒子取 `ranges.speed.p95` 与 `speed.min`
7. 变量名严格区分大小写：`H` / `Z` / `Vel` / `U` / `V`

---

## 3. 映射设计（NC → twoWater）

### 3.1 变量映射

| NC 变量 | twoWater 变量 | 处理 |
|---|---|---|
| `water_depth` | `H` | 栅格化后写入；nodata=-9999 |
| `water_surface` | `Z` | 同上 |
| `vx_values` | `U` | 同上 |
| `vy_values` | `V` | 同上 |
| —（计算） | `Vel` | 每个像元上 `Vel = sqrt(U² + V²)`（或先在顶点算 speed 再插值，二选一，需全文一致） |
| `time_stamp` | `times` / `bandTimes` | 帧序号 × 3600 秒，保留两位小数字符串：`"0.00"`, `"3600.00"`, …（相对秒，与 jz 同口径） |
| `vertices` + `triangles` | — | 只用于栅格化，不写入产物 |

### 3.2 目标网格设计（推荐）

沿用 jz 的 `cellsize = 5 m`（和源网格 ~5 m 分辨率匹配，不丢信息）：

| 项 | 值 |
|---|---|
| cellsize | 5 m |
| origin（左下角，EPSG:4547） | `[402090, 2853910]`（对齐 5 m 取整，并完整包住 mesh bbox） |
| width × height | **386 × 767**（= 296,062 像元） |
| 网格范围（EPSG:4547） | x `402090–404020`，y `2853910–2857745` |
| `bbox`（WGS84） | west `113.023527839`, south `25.789798359`, east `113.043051973`, north `25.824537952` |
| `corners`（WGS84，EPSG:4547→4326 转换） | sw `[113.023811522, 25.789798359]`，se `[113.043051973, 25.789926217]`，ne `[113.042773879, 25.824537952]`，nw `[113.023527839, 25.824409897]` |
| `crs` | `"EPSG:4547"` |

> 说明：`corners` 用的是**栅格边界**（不是网格顶点 bbox 的近似）在 4547→4326 下的真实四角，带投影收敛的微小倾斜（nw/sw 经度差 0.0003°），前端 `uvToGeo` 双线性换算正好匹配。
> 备选网格：2 m（963×1916≈184.6 万像元，接近 jz 体量，体积大 6 倍）；10 m（193×384，会丢网格细节）。**推荐 5 m**。

### 3.3 栅格化算法（核心步骤）

**输入**：`vertices[N,3]`（只用 x,y；z 全 0）、`triangles[M,3]`、每帧每变量 `values[N]`。
**输出**：每帧每个变量的 `float32[H, W]` 数组（row 0 = 北），无效 = `-9999`。

步骤：

1. **预处理（一次性）**：对每个像元中心 `(cx, cy) = (ox + (gx+0.5)*5, oy + (gy+0.5)*5)`（注意 **row 0 对应 y 最大行**：`y = oy + (H-1-gy+0.5)*5`），找出它落在哪个三角形内，并算重心坐标 `(w0, w1, w2)`。得到稀疏表：`cell_idx[]`, `tri_id[]`, `w0[]`, `w1[]`, `w2[]`。
   - 实现：给三角形建网格桶索引（按 5 m 格分桶）→ 每像元只测试所在桶内候选三角形 → 标准重心法（三个子三角形面积符号一致即在内）。
   - **不在任何三角形内的像元**：保持 nodata。
2. **逐帧插值**（向量化 numpy）：
   ```python
   # 以 H 为例；Z/U/V/Vel 同理（同一套 cell→tri 映射）
   v0 = vals[tri[:, 0]]; v1 = vals[tri[:, 1]]; v2 = vals[tri[:, 2]]
   ok = np.isfinite(v0) & np.isfinite(v1) & np.isfinite(v2)   # 三顶点都湿
   out = np.full(H * W, -9999.0, dtype=np.float32)
   out[cell[ok]] = w0[ok] * v0[ok] + w1[ok] * v1[ok] + w2[ok] * v2[ok]
   ```
   - **湿区判定**：三顶点都有效才插值，任一 NaN → 该像元 nodata。这样湿区边界与网格湿区严格一致（不会把干区算成 0 或把边界插出半干半湿）
   - 可以额外要求 `H > 0`（有效值最小已是 0.01，天然满足）
3. **Vel**：对每帧每像元 `Vel = sqrt(U*U + V*V)`（只在 U/V 都有效的像元上算；或统一按 `ok` 掩码）
4. **方向**：numpy 构造时 `row 0 = 北`（即按 y 从大到小填行），LERC 原样存，前端不需要额外翻转（`TimeSeriesLayer` 的纹理 `flipY=true` 已处理；Z 在 CPU 侧 `flipV` 一次）

**边界细节（可调）**：5 m 像元中心恰好在三角形边上时归哪个三角形都行（连续场差异可忽略）；如果实测边界锯齿明显，可在三角形内做 2×2 子采样再平均（可选，非必须）。

**计算量评估**：预处理 ≈ O(M + W·H)（369k 三角形、296k 像元，几分钟内）；逐帧 ≈ O(有效像元数)，176 帧 × 4 变量，纯 numpy 预计 **1–3 分钟**；内存按 chunk 流式写，每帧 5×1.18 MB ≈ 5.9 MB，无需一次性装下 1 GB。

---

## 4. 输出文件设计

### 4.1 分块（chunkSize = 20）

- 176 帧 ÷ 20 = 8 个满块 + 1 个 16 帧尾块 = **9 chunks / 变量**，5 个变量共 **45 个 LERC 文件**
- 命名沿用 `lerc/<Var>_chunk%03d.lerc`，`<Var>` ∈ `H, Vel, U, V, Z`
- `meta.chunks` 每项：`{ "variable": "H", "index": 0, "file": "lerc/H_chunk000.lerc", "bandTimes": ["0.00","3600.00",…], "bands": 20 }`
- `meta.times` = 176 个时间字符串（与 `bandTimes` 全一致，保留无妨）
- `meta.chunkSize = 20`

### 4.2 LERC 编码 —— ⚠️ 实测发现的版本兼容问题

| 项 | 现有 jz 文件 | Python `lerc` 4.0.1 编码结果 |
|---|---|---|
| 头部魔数/版本 | `Lerc2 ` + **version 2** | `Lerc2 ` + **version 6** |
| 组织方式 | 单文件内 **20 个单波段 blob 顺序拼接**（解析第 i 个 blob 的 `blobSize` 逐段跳过；20 段刚好覆盖整个文件） | 1 个多波段 blob（shape 传 `(B,H,W)`，`nValuesPerPixel=1`） |
| 项目 `lerc@2.0.0` 解码 | ✅ 正常（返回 20 个 Float32Array） | ❌ **乱码/错误值**（能读出宽高/band 数，但浮点数据错） |
| `lerc@4.3.2`（WASM）解码 | ✅ 正常（向后兼容） | ✅ 正确（`await Lerc.load()` 后） |

**结论与两条路线**：

- **路线 A（推荐、已验证）**：升级前端 `lerc` 依赖 `2.0.0 → 4.3.2`，`lerc.worker.ts` 改为异步加载 WASM：
  ```ts
  import * as Lerc from 'lerc';
  import wasmUrl from 'lerc/lerc-wasm.wasm?url';
  let ready = false;
  async function ensureLerc() {
    if (!ready) { await Lerc.load({ locateFile: () => wasmUrl }); ready = true; }
  }
  // worker 处理前 await ensureLerc(); 再 Lerc.decode(bytes)
  ```
  已实测：4.3.2 能正确解码 pylerc v6 多波段 blob（`d.pixels.length === bands`，数值正确），也能解码现有 jz v2 文件（兼容老数据不回归）。
- **路线 B**：坚持 `lerc@2.0.0`，需要产出 Lerc2 v2 格式的编码器。尝试过调用 libLerc 4.x 的 `lerc_encodeForVersion` 强制旧版本，但本机 DLL 写出的仍是 version 6（参数语义与预期不符），旧版 pylerc 的 DLL 也因依赖缺失无法加载——**此路未走通，不建议再投入**（要自己实现 Lerc2 v2 编码器，不划算）。

**编码 API 实测（Python 4.0.1）**：

```python
import lerc
# 两次调用：先问所需字节数，再写入缓冲区；返回 (status, nBytes) / (status, nBytesWritten, buffer)
r1 = lerc.encode(arr, 1, False, None, 0.0, 0)        # arr: float32 (B,H,W)，nValuesPerPixel=1，maxZErr=0（无损）
r2 = lerc.encode(arr, 1, False, None, 0.0, r1[1])
blob = bytes(r2[2])                                  # 多波段 Lerc2 v6 blob
```
> 注意：`maxZErr` 不能用负值（返回错误码 2）；float32 用 `0.0` 实测可无损编码。

### 4.3 `meta.json` 样例（按以上方案生成）

```json
{
  "format": "lerc",
  "variables": ["H", "Vel", "U", "V", "Z"],
  "chunkSize": 20,
  "grid": { "width": 386, "height": 767, "cellsize": 5, "origin": [402090, 2853910] },
  "bbox": { "west": 113.023527839, "south": 25.789798359, "east": 113.043051973, "north": 25.824537952 },
  "corners": {
    "sw": [113.023811522, 25.789798359],
    "se": [113.043051973, 25.789926217],
    "ne": [113.042773879, 25.824537952],
    "nw": [113.023527839, 25.824409897]
  },
  "nodata": -9999,
  "crs": "EPSG:4547",
  "ranges": {
    "H":   { "min": 0,        "max": 3.3184,   "p95": 1.5944, "p97": 1.8213, "p99": 2.2012 },
    "Z":   { "min": 145.4424, "max": 159.1676, "p95": 155.4793, "p97": 155.7785, "p99": 157.6621 },
    "U":   { "min": -2.5355,  "max": 1.4607,   "p95": 0.5042, "p97": 0.6154, "p99": 0.7949 },
    "V":   { "min": -2.2151,  "max": 2.2533,   "p95": 1.3523, "p97": 1.5574, "p99": 1.8390 },
    "Vel": { "min": 0,        "max": 2.9033,   "p95": 1.5473, "p97": 1.7344, "p99": 2.0145 },
    "speed": { "min": 0.001,  "max": 2.9033,   "p95": 1.5473, "p97": 1.7344, "p99": 2.0145 }
  },
  "times": ["0.00", "3600.00", "7200.00", "…", "630000.00"],
  "chunks": [
    { "variable": "H", "index": 0, "file": "lerc/H_chunk000.lerc",
      "bandTimes": ["0.00", "3600.00", "…（20 个）"], "bands": 20 }
  ]
}
```

说明：
- 上表 `ranges` 是对**源顶点有效值**的统计（栅格化后可按像元再统计一次，数值会略有差异，口径以像元为准更一致）
- jz 管线把 `H.min` 写死 0；本数据本就是 0.01，写成 0 可接受（前端用 `v < u_min + 0.01 → 透明`，阈值正好 0.01）
- `speed.min` 沿用 jz 约定写 `0.001`（前端粒子 `minSpeed` 语义：低于它视为 0）
- `quantiles`、`fence`、`mask`、`points` 可省略（前端代码对缺省有防护：`quantiles` 不用；`fence` 缺失→`loadFence` 返回 null→退回速度阈值；`mask/points` 前端不读）

### 4.4 可选产物

- **fence.bin**（可选）：取「任一帧为湿」的三角形，把三角形三个顶点按栅格 bbox 归一化到 UV `[0,1]`，按 float32 每三角形 6 个 UV 写出（`meta.fence = {file:"fence.bin", format:"float32", count, grid:{width:386,height:767}, bbox:{u0:0,v0:0,u1:1,v1:1}}`）。`fence.ts` 会严格校验字节数 `count*6*4`。不做也能用（粒子种子退化为按 U/V 速度找流区，稳态 795 个湿点也能播起来）。
- **extract.json**（可选）：可以用 `outputDataSet1D.nc` 的 78 个断面生成 `sections`（每断面 144 帧 `Water Surface`/`Flow`）；`points` 源数据里没有站点观测，可省或选几个网格点构造。前端 `ExtractStations` 失败只打日志，不影响主图层。
- **mask.png / points/**：不做。

### 4.5 输出目录建议

```
gisdata/cz/model/110901/          (或用场景名 06年)
├── meta.json
├── lerc/  (45 个 .lerc)
├── fence.bin       (可选)
└── extract.json    (可选)
```

---

## 5. 前端适配清单（必须改，否则数据对了画面错）

| # | 位置（当前代码） | 现状 | 对 cz 数据的影响 | 建议改法 |
|---|---|---|---|---|
| 1 | `lib/time-series-layer.ts:17` `Z_FORCE_ZERO_T = 600`；`:440` `if (t <= 600) t = 0` | jz 前 600 s 数据异常特判 | 本数据前 39 帧（0–136800 s）本来就全 NaN；若保留 `t<=600→0`，开头 600 s 会被钉在全干的第 0 帧（不影响其它时刻），但逻辑上属于 jz 专用 hack | 删除或改为读 `meta` 可选项（如 `meta.hacks.firstValidTime`） |
| 2 | `lib/time-series-layer.ts:415` `fb = 302`；`:430` `temp < 295.8 ? 295.8 : temp` | 水面几何高程兜底/下限 | **致命**：cz 水位 145–159 m，会被全部抬到 295.8 m | 改成按 `meta.ranges.Z` 计算：兜底 `fb = zr.min - 1`（或可配置 `meta.zFallback`），下限不写死（去掉 clamp 或 `meta.zFloor`） |
| 3 | `lib/particle-flow-layer.ts:13` `Z_FORCE_ZERO_T`；`:489` `fb = 302`；`:496` `forceZero`；`:504` `< 295.8` | 同上（粒子模式） | 同上，粒子所在水面也会被抬到 295.8 m | 同上，两处共用一份 meta 配置 |
| 4 | `index.vue:55` `scenarios = ["0.5P","1P","2P","5P"]` | 工况写死 | cz 没有这些工况 | 从 `meta`/配置文件/路由参数读取场景列表；`scenarioLabel` 对非 `P` 命名直接返回原字符串即可 |
| 5 | `index.vue:239` `/jz/3dtiles/tileset.json`；`:562` `/jz/dem` | 地形/倾斜摄影写死 jz 路径 | cz 需要换地形/倾斜摄影 | 路径配置化；cz 素材已有：`gisdata/cz/dem/chenzhouDem`（含 layer.json）、`gisdata/cz/3dt/zxcq/tileset.json` 等 |
| 6 | `lib/time-series-layer.ts:146`、`lib/particle-flow-layer.ts:113`、`lib/extract-stations.ts:55`、`lib/fence.ts:9` 的 `/jz/model/${dataDir}/` | 数据根写死 jz | 需要指向 cz 数据目录 | 同 4：配置 `modelBase`（例如 `cz/model/110901`） |
| 7 | `index.vue:51-52` `PLAY_BACK_2D`（0.2 s 推进 1 分钟）；`:5` 面板 `:step="10 * 60 * 1e3"` | 按 jz 的时间步设计 | 本数据步长 1 小时、共 7 天：0.2 s/分钟 → 全程 ~34 分钟，太慢；步进条按 10 分钟一格也过密 | 步长/播放速度按 `meta` 或数据步长配置（如 0.2 s/帧 → 全程 ~35 s；步进 1 小时） |
| 8 | `lerc.worker.ts` + `package.json` 的 `lerc@2.0.0` | 同步 decode | 无法解码 pylerc 4.x 输出的 v6 blob（见 §4.2） | 升级 `lerc@4.3.2`，worker 里 `await Lerc.load()` + wasm URL（已验证兼容旧数据） |
| 9 | `index.vue:344` `startT = 0`、`updateTime` 起点 | 从第 0 帧开始 | 第 0 帧全干，初始画面空白 | 可把默认起始时刻设为首个有效帧（例如裁掉前 39 帧，或 `startTime` 可配置/跳转到 35 帧） |
| 10 | `lib/time-series-layer.ts` 默认 `K` 色阶/图例 | 正常按 ranges 生成 | `Math.round(H p95)=2` 等，正常 | 无需改 |

> 说明：`meta.json` 里没有的字段（如 `quantiles`、`mask`、`points`）前端已做缺省防护，不会报错；`ExtractStations.create` 失败会被 catch。

**另外注意**：源数据 `water_surface` 是**水位高程**，而前端 Z 模式会用它作为水面网格高度（`updateZGrid`）；没有地形 DEM 时地面参考是 Cesium 地形（`/cz/dem/chenzhouDem`）。本数据顶点 z 全 0，**不能**用顶点 z 当地面。

---

## 6. 体积与性能估算

| 项 | 估算 |
|---|---|
| 目标栅格 | 386×767 = 296,062 像元 |
| 单帧单变量原始体积 | 296,062 × 4 B ≈ **1.18 MB** |
| 全量原始体积（5 变量 × 176 帧） | ≈ **1.04 GB** |
| LERC 文件数 | 45（9 chunks × 5 变量），每 chunk ≤ 20 band |
| 压缩后体积（估） | 湿区占比很小（峰值 9,634 湿顶点 / 185,741，约 5%；栅格后类似），LERC 稀疏压缩后预计 **20–60 MB** 量级（需实际编码后确认；jz 原始 5 GB → 175 MB 可作参考） |
| 单 chunk 解码内存 | 20 × 1.18 MB ≈ 23.6 MB（解码时在 worker 内） |
| 前端常驻缓存 | `FRAME_CAP=60` 帧 LRU；标量/粒子单层常见仅数帧 × 1.18 MB，稳定在 **几十 MB** |
| 栅格化耗时 | 预处理（三角形定位+重心权重）几分钟；逐帧插值 176 帧×4 变量估计 1–3 分钟（numpy 向量化） |
| 页面首屏 | 只拉 `meta.json`（约几十 KB）+ 当前帧对所在 chunk（首次约 1–2 MB），与原 jz 流程一致 |

---

## 7. 风险与注意事项

| 风险/注意点 | 说明 | 应对 |
|---|---|---|
| **Z 高程被写死 295.8** | 不改前端必错（水面飞到 295.8 m） | 列入 P1 必做；改成 meta 驱动（见 §5 #2/#3） |
| **LERC v6 与旧解码器不兼容** | 已实测：`lerc@2.0.0` 解 pylerc 输出得到乱码 | 升级 `lerc@4.3.2` 并 `await Lerc.load()`（已验证新旧数据都能解）；回归测试现有 jz 页面 |
| **CRS 假设** | EPSG:4547 是从 cz-fixed 代码与经纬度反算推断的；若实际是别的带号/基准，整体会平移几百米 | 与数据提供方确认；上线前用 cz 地形/倾斜摄影底图叠加验证（Z 约 150 m 与地形吻合即对） |
| **前 39 帧全空** | 初始画面空白/时间轴前段无数据 | 可裁剪空帧（转换时丢掉前 39 帧，时间从 0 开始）或前端设置默认起始时刻；建议**保留原始帧但在 meta 里记录 `firstValidIndex`** 供前端跳转 |
| **干湿边界** | 三角形三顶点都必须有效才插值，边界会略向内收缩（≈半个网格） | 5 m 栅格下影响可忽略；需要更贴边可做 2×2 子采样 |
| **网格仅覆盖 bbox 的 54%** | 河道走廊之外无三角形 | 未覆盖像元写 -9999；前端遇到 nodata 显示透明，正常 |
| **顶点 z = 0** | 没有地形高程；`getHeightGrid` 的兜底地形来自 Cesium 地形 | 必须给 cz 配正确地形（已有 `cz/dem/chenzhouDem`）；Z 水面高程来自 `water_surface` |
| **label 全 0** | 没有河道/地表属性区分 | 本方案不使用；若以后需要可用 `fence.bin`/湿区掩膜 |
| **时间绝对日期** | `time_stamp` 是 2006-07-01 起的绝对时间；twoWater 面板显示的是「当天零点 + 相对偏移」 | 现有体验一致；如要显示真实日期可把起始时间存 `meta.startTime` 并扩展 ybPanl |
| **多文件/多工况** | 110901 只是其中一个 planId；同目录还有 110902…、314 等 | 转换脚本做成参数化（输入 nc，输出目录 + 场景名），批量可跑 |
| **磁盘空间** | 产物 20–60 MB + 中间数组（若全在内存 1 GB） | 流式按 chunk 生成，逐帧插值写盘，内存可控 |

---

## 8. 实施步骤建议（P0 → P2）

### P0：转换脚本（1–2 天）

1. 写独立 Python 脚本（建议放 `scripts/nc2twowater/`，依赖 `numpy`、`netCDF4`、`pyproj`、`lerc`）：
   - 读 NC → 校验维度/变量/时间
   - 构建 5 m 网格与 `cell → (tri, bary)` 映射（一次）
   - 逐帧栅格化 H/Z/U/V，算 Vel、应用 NaN→-9999
   - 写 `lerc/<Var>_chunkNNN.lerc`（每 20 帧一个多波段 blob）与 `meta.json`
   - 计算并写入 `ranges`（min/max/p95/p97/p99）
2. 自检：
   - 还原对比：随机抽像元/帧，与源顶点插值结果一致
   - LERC 回读（Python 解码或升级后的 JS 解码）尺寸/波段/值正确
   - 湿像元计数趋势与源数据一致（峰值应在 03JUL 04:00 附近，约 1 万湿点量级）
3. 输出样例数据目录（可先指向 `cz/model/110901`）

### P1：前端适配（0.5–1 天）

1. `package.json`: `lerc` 升 `4.3.2`；`lerc.worker.ts` 加 `await Lerc.load({ locateFile })`
2. 参数化：`modelBase`、地形/倾斜摄影路径、工况列表（读 meta/配置）
3. 去掉/参数化 jz 硬编码：`295.8`、`302`、`Z_FORCE_ZERO_T`、`t<=600`
4. 时间轴：步长 `step`、播放速率 `PLAY_BACK_2D` 按数据配置；默认起始时刻
5. 本地 dev 联调（`.env.development` 的 `VITE_APP_GISDATA` 指向能访问到 cz 数据的 nginx）

### P2：可选增强（0.5 天）

- 生成 `fence.bin`（用任意帧湿三角形）→ 粒子流区更准
- 用 `outputDataSet1D.nc` 生成 `extract.json` 的 sections/points
- 裁剪前 39 帧/设置默认起播帧
- 批量转换其它 NC（110902、314、202611 各场景）

### 验收标准

- [ ] `meta.json` 可被前端读取，`chunks` 覆盖 5 变量 × 176 帧
- [ ] H/Z/Vel 标量模式正常渲染；峰值时刻（帧 52，03JUL 04:00）H 最大约 3.32 m，Z 约 145–159 m
- [ ] 水面几何高度正确（落在约 150 m 地形上，不是 295.8 m）
- [ ] 粒子模式能沿河道流动、无报错
- [ ] 切换工况/类型/拖动时间轴正常，无内存暴涨
- [ ] 原有 jz 数据（0.5P 等）页面不回归（lerc 升级后仍能打开）

---

## 9. 备选方案 B：前端直接渲染三角网格（不走栅格化）

`cz-fixed` 里已有现成的三角网 Cesium 渲染实现：
`D:/code-liukun/cz-slf-admin-2.0/code/cz-fixed/src/views/cesiumMap/controlPanel/numericalValue/triangleGrid/flood-primitives.ts`（655 行，Cesium 自定义 Primitive + 顶点纹理/色带）和 `index.vue`（读 `vertices/triangles` + 每帧 `Int32Array` 数据）。

做法：NC 直接转成 `vertices + triangles + 每帧顶点数组` 存入静态目录（或保持 NC），前端新增一个「三角网水动力」图层（类似 twoWater 的标量/粒子但不复用 LERC 管线）。

| 对比项 | 方案 A：栅格化→LERC（推荐） | 方案 B：三角网直渲 |
|---|---|---|
| 复用 twoWater UI/图层/时间轴 | ✅ 几乎全复用 | ❌ 新写图层（可参考 cz-fixed） |
| 实现工作量 | 2–4 人日 | 3–7 人日（粒子模式更难） |
| 精度 | 5 m 重采样，损失很小（网格≈5 m） | 原始网格，无损失 |
| 数据量 | 压缩后 20–60 MB | 每帧 4 变量 × 185741 × 4B ≈ 2.97 MB；176 帧 ≈ 523 MB（可压缩） |
| 运维 | 与 jz 同一套数据格式/加载器 | 新格式、新加载器 |
| 适用 | **让 110901 尽快在 twoWater 里展示** | 后续要持续接更多 NC、追求保真 |

**建议**：先用方案 A 落地（快、风险低、复用现有全部交互），以后需要更高保真再评估 B。两者可共存（B 作为新图层独立存在）。

---

## 10. 附：关键实测命令与证据摘要

```text
# NC 结构
dimensions: time=176, vertices=185741, triangles=369537, tri_point=3
variables: vertices(f8 Nx3, z全0) / triangles(i4 Mx3, 0-based) / label(i4 全0)
           time_stamp(str: 01JUL2006 00:00:00 → 08JUL2006 07:00:00, 1h)
           water_surface / water_depth / vx_values / vy_values (f4 176×185741, NaN=干)
网格边长中位数 ≈ 4.98 m；三角形面积中位数 ≈ 10.7 m²；三角网总面积 3.954 km²（bbox 7.38 km²）
第 0–38 帧全 NaN；第 39 帧 (02JUL 15:00) 首次有值；峰值 第 52 帧 (03JUL 04:00) 9634 个湿顶点；稳态 ~795 个
CRS：cz-fixed 代码 proj4('EPSG:4547','EPSG:4326')；反算 (402091.86, 2853913.3) → (113.02383E, 25.78983N) 郴州
全量有效值：H 0.01–3.318 (p95 1.594)、Z 145.44–159.17 (p95 155.48)、
            U -2.536–1.461、V -2.215–2.253、speed 0–2.903 (p95 1.547)
LERC：jz 现有文件 = Lerc2 v2，20 个单波段 blob 顺序拼接（解析 blobSize 逐段）；
      pylerc 4.0.1 → Lerc2 v6 多波段单 blob；lerc@2.0.0 解码 v6 得错误值；lerc@4.3.2 + Lerc.load() 正确解码 v6 且兼容 v2
110901.nc ≡ 202611/06年/triangular_mesh_demo.nc；110902.nc ≡ 20年一遇/triangular_mesh_demo.nc（cmp 字节一致）
```

---

## 11. 方案 B 详细设计：三角网直渲 + 5 变量 + 流场（已确认采用）

> 用户已选定方案 B：**保留原始非结构三角网直接渲染**，显示变量 `["H", "Vel", "U", "V", "Z"]`，并提供流场（粒子）。
> 本节是在 §9 方案 B 概述基础上的落地设计。

### 11.1 结论与依据

**可以实现。** 三个环节都有可复用参照：

- **三角网渲染**：`cz-fixed/.../triangleGrid/flood-primitives.ts` 已有同规模（185,741 顶点 / 369,537 三角形）的 Cesium 自定义 Primitive 实现：顶点值纹理 + 色带纹理 + 网格线叠加
- **粒子流场**：twoWater 的 `particle-sim.ts`（WebGL2 粒子 ping-pong 推进 + 拖尾 + 速度着色）可改造
- **数据**：NC 中每个时间帧的 `H/Z/U/V` 的 NaN（干区）掩膜**完全一致**（已逐帧验证：176 帧全部相同；全量湿顶点-帧样本共 **258,808** 个），因此可以用「每帧一份湿顶点索引 + 4 个值数组」稀疏存储，整包仅约 **5 MB**（源 NC 533 MB）

不需要栅格化、不需要 LERC（因此不涉及 §4.2 的 LERC 版本问题）。

### 11.2 数据产物设计（新的 mesh 包，放在 `gisdata/cz/model/110901/`）

```
gisdata/cz/model/110901/
├── meta.json     元数据（时间、值域、偏移表、bbox、网格信息）
├── mesh.bin      顶点 + 三角形
├── frames.bin    稀疏帧数据（湿顶点索引 + H/Z/U/V）
└── lookup.bin    粒子流查表（5 m 网格 → 三角形 id + 重心权重，可选但推荐）
```

#### mesh.bin

| 内容 | 编码 | 体积 |
|---|---|---|
| 顶点数 / 三角形数 | uint32 × 2 | 8 B |
| 顶点 WGS84 经纬度 | float64 `[lon, lat]` × 185,741（预先用 pyproj EPSG:4547→4326 转好，或存 EPSG:4547 x/y 由前端 proj4 转） | 2.97 MB |
| 三角形索引 | uint32 × 369,537 × 3（0-based） | 4.44 MB |

> 顶点 z 全 0 不存；地形来自 `cz/dem/chenzhouDem`，水面高程来自每帧 `water_surface`（Z）。

#### frames.bin（稀疏，按帧连续排列）

每帧：

```
uint32 wetCount
uint32 indices[wetCount]          // 本帧湿顶点的顶点号（H/Z/U/V 共用）
float32 H[wetCount]
float32 Z[wetCount]
float32 U[wetCount]
float32 V[wetCount]
```

- `Vel` 不存，渲染时 `sqrt(U²+V²)` 计算（省 20%）
- 总大小：258,808 × (4 + 16) = **5.18 MB**；meta.json 记录每帧的 `offset`、`byteLength`、`wetCount`、`time`
- 前端可整包一次拉取（gzip 后约 2–3 MB，nginx 对 .bin 开 gzip 即可），也可按 offset Range 懒加载

#### meta.json（样例）

```json
{
  "format": "mesh",
  "variables": ["H", "Vel", "U", "V", "Z"],
  "vertexCount": 185741,
  "triangleCount": 369537,
  "crs": "EPSG:4547",
  "bbox": { "west": 113.02353, "south": 25.78980, "east": 113.04305, "north": 25.82454 },
  "center": [113.0333, 25.8072],
  "times": ["0.00", "3600.00", "…", "630000.00"],
  "startTime": "2006-07-01T00:00:00",
  "firstValidFrame": 39,
  "ranges": {
    "H":   { "min": 0, "max": 3.3184, "p95": 1.5944, "p97": 1.8213, "p99": 2.2012 },
    "Z":   { "min": 145.4424, "max": 159.1676, "p95": 155.4793 },
    "U":   { "min": -2.5355, "max": 1.4607, "p95abs": 0.78 },
    "V":   { "min": -2.2151, "max": 2.2533, "p95abs": 1.44 },
    "Vel": { "min": 0, "max": 2.9033, "p95": 1.5473 }
  },
  "frames": [ { "t": "0.00", "wetCount": 0, "offset": 0, "length": 4 } ]
}
```

#### lookup.bin（粒子流用）

- 5 m 规则网格（`origin=[402090,2853910]`, 386×767），每像元存 `RGBA32F = (triangleId, w0, w1, w2)`，`triangleId = -1` 表示不在网格内；无权重的像元可只存 triId 与权重
- 体积 296,062 × 16 B = **4.74 MB**（也可以直接转换时用方案 A 的 `cell→(tri,bary)` 映射结果写出）
- 用途：粒子在 UV/米制坐标推进时，O(1) 查所在三角形与重心权重，再用顶点 U/V 纹理插值速度——**粒子严格运行在三角网格流场上**，不需要栅格化速度场

### 11.3 标量渲染（H / Vel / U / V / Z）

新建 `lib/mesh-layer.ts`，参考 `flood-primitives.ts` 的 Cesium 自定义 Primitive（DrawCommand + 自写 shader）：

1. **静态缓冲**（一次性）
   - `positionHigh` / `positionLow`：顶点 ECEF（在 h=0 处）拆分高低位 float32，保证 Cesium 相对眼精度
   - `normal`：每个顶点的地心法向（`Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal`），用于高度位移
   - `dataIndex`：`0..185740` 的顶点号 float
   - 索引缓冲：`triangles`（Uint32，369,537×3）
2. **每帧数据 → 纹理**
   - 顶点值纹理：185,741 个 float32（R32F），按 `512×363`（或同类）2D 排布，`texelFetch` 按顶点号取
   - 帧对插值：两张纹理 `u_tex0` / `u_tex1` + `u_blend`（与 twoWater 时间插值完全一致）；Z 也需要一组帧对纹理用于高度
   - 从 frames.bin 稀疏数据还原全长数组：`Float32Array(185741).fill(NaN)` 后按 indices 填值，上传纹理
3. **顶点着色器**（核心）
   - 取当前变量 v（当前帧/下一帧混合）；同时取 Z 帧对得水面高程 `h = mix(z0, z1, blend)`
   - 顶点位置：`pos = basePos + normal * h`（`ECEF(0) + 大地法向 * 高程` 数学上精确等于 `ECEF(lon,lat,h)`，所以高度每帧变化不需重建顶点缓冲）
   - 干顶点（NaN/不在湿掩膜）：输出 `alpha = 0`；高度用一个兜底值（如帧最小 Z 或该顶点最近有效 Z），避免边界三角形拉出尖刺
   - 输出 `v_uv`、`v_value`、`v_wet`
4. **片元着色器**
   - 5 段顺序色带（与 twoWater 一致）：`#002166→#008cd9→#33bf4c→#f2d933→#d91a1a`；用 `u_min/u_max`（取 `ranges.min` 与 `p95`）
   - **U / V 有符号**：改用发散色带（负=蓝 → 0=白/透明 → 正=红），范围 `[-p95abs, +p95abs]`；`Vel` 在 shader 里 `sqrt(U²+V²)` 参与色带
   - 透明度 `u_alpha`、干区透明
5. **网格线叠加（体现三角网，可选开关）**
   - 静态 `LINES` 索引缓冲：三角形三条边（369,537×6 个 Uint32 ≈ 8.9 MB），或 shader 线框
   - 网格线顶点着色器复用同一套 `basePos + normal * Z` 高度函数 → 线贴在动态水面上
   - lil-gui 加「网格线」开关（默认开，可关）
6. **集成**
   - 沿用 twoWater `index.vue` 的时间轴 `ybPanl`、图例、lil-gui、透明度、`updateTime`、加载态
   - 变量下拉：`H / Vel / U / V / Z` + `粒子流`（与 twoWater 的「类型」一致）
   - 地形改用 `cz/dem/chenzhouDem`；倾斜摄影 `/cz/3dt/.../tileset.json`
   - 相机初始 `flyTo` 到 mesh 中心（约 113.033, 25.807），高度 3–4 km
   - 时间：`meta.times` 相对秒（0…630000，步长 3600）；默认起始帧设为 `firstValidFrame`（39，02JUL 15:00）避免开场全干；播放速率按 1 帧/0.2s 左右配置

### 11.4 流场（粒子）

目标：与 twoWater 的「粒子流 UV」同观感（沿 U/V 流动的带拖尾粒子，按速度着色）。

**推荐：mesh-native 粒子（不栅格化速度场）**

1. **粒子模拟画布**：WebGL2 2D 画布（复用 `particle-sim.ts` 的 ping-pong 位置纹理 / 推进 / 拖尾 fade / 点着色结构），位置用 bbox 归一化 UV 或 EPSG:4547 米坐标
2. **速度采样（shader）**：
   - 位置 → lookup 纹理所在格 → `(triId, w0, w1, w2)`；`triId < 0` 视为干区
   - 由顶点号 `triId*3+k` 在 U/V 顶点纹理（当前帧/下一帧，按 blend 混合）取 3 个顶点的 U、V
   - 重心插值得到 `(u, v)`（m/s）；`pos_m += (u, v) * dt * 速度系数`（注意 U/V 轴对应 EPSG:4547 x/y，即东/北）
3. **重生/回收**：出界、干区、速度低于阈值、超寿命 → 从湿顶点 UV 种子重生（可按当前帧湿顶点表生成种子）
4. **渲染到网格**：粒子画布（颜色+透明度=轨迹）上传为 Cesium Texture，作为 mesh 水面几何的 `st`（= bbox 归一化经纬度 UV）采样贴图；或粒子层用独立 quad/同一水面几何
5. **时间插值**：U/V 顶点纹理同标量一样用帧对 + blend
6. **UI 参数**：沿用 twoWater 的 count/advect/fade/life/dropRate/brightness/pointSize/blendMode/opacity；`speedMax` 取 `ranges.Vel.p95`（1.55）

**备选（省事、混合路径）**：把 U/V 再用方案 A 栅格化为 5 m 规则场（LERC 或 raw），粒子继续用现有 `ParticleFlowLayer`/`ParticleSim`；标量仍走三角网直渲。缺点：多一套数据/管线，且粒子不完全贴网格；适合先跑通 demo。

### 11.5 体积与性能估算

| 项 | 估算 |
|---|---|
| 下载总量 | mesh 7.4 MB + frames 5.2 MB + lookup 4.7 MB ≈ **17.3 MB 原始**（gzip 后约 6–8 MB）；源 NC 533 MB |
| GPU 几何 | 185,741 顶点 / 369,537 三角形（约 110 万索引）——与 cz-fixed 现网实现同规模，无压力 |
| 顶点纹理 | 185,741 float32 = 743 KB/张；最多同时 ~8 张（当前变量 2 + Z 2 + U/V 4）≈ 6 MB GPU |
| 帧对切换上传 | 每帧对 1–2 次/秒，每次 743KB × 2–4 张，平稳 |
| 粒子 | 默认 65k–262k；每粒子每帧约 7 次纹理采样（lookup 1 + 2 帧×3 顶点×2 变量≈更多），262k 量级 GPU 可接受，可按需降 count |
| 首屏 | meta.json（几十 KB）+ mesh/frames 包（一次性） |

### 11.6 新增/改动文件

| 文件 | 内容 |
|---|---|
| `scripts/nc2mesh/nc2mesh.py`（新） | NC → mesh.bin / frames.bin / lookup.bin / meta.json |
| `twoWater/lib/mesh-data.ts`（新） | 加载 meta/mesh/frames/lookup；稀疏→全长数组；帧缓存 |
| `twoWater/lib/mesh-layer.ts`（新） | Cesium 自定义 Primitive：5 变量着色 + 动态 Z 高度 + 网格线 + 图例范围 |
| `twoWater/lib/mesh-particle.ts`（新） | mesh-native 粒子流（或先用混合路线） |
| `twoWater/index.vue`（改）或新组件 `WaterMesh` | 接入网格图层；path/场景/步长参数化；地形路径换 cz |
| 现有 raster `TimeSeriesLayer` / `ParticleFlowLayer` | **不动**（jz 数据继续用） |

### 11.7 注意事项

| 项 | 说明 |
|---|---|
| 顶点 z 全 0 | mesh 本身没有地形高程；水面高度用 `water_surface`（Z，145–159 m），地面参考用 `cz/dem/chenzhouDem` |
| 帧 0–38 全空 | 默认起播帧设为 39（02JUL 15:00）或把时间轴起点移到该时刻 |
| U/V 轴向 | 假设 `vx→x（东）`、`vy→y（北）`，与 EPSG:4547 一致；渲染后需目视确认流向沿河道，如反向可在 shader/转换时取反 |
| 干区边界 | 湿掩膜来自顶点；干顶点 alpha=0；边界三角形可能被拉向兜底高度，可后续微调（用最近有效 Z 等） |
| U/V 色带 | 有正负，建议发散色带；不要沿用顺序色带 |
| 深度/剔除 | 水面是半透明表面，需正确处理 depthTest / cull（cz-fixed 里 depthTest 关掉了，直接搬会在 3D 地形场景里层次不对） |
| 不存在 Lerc 依赖 | 方案 B 不需要 LERC 解码/升级，也就绕开了 §4.2 的 v6 兼容问题 |

### 11.8 工作量

| 阶段 | 估算 |
|---|---|
| 转换脚本（mesh/frames/lookup/meta + 校验） | 0.5–1 天 |
| 标量网格渲染（5 变量 + Z 高度 + 色带 + 网格线 + 时间/图例/GUI 集成） | 1–1.5 天 |
| 流场粒子（mesh-native；先混合路线可减半） | 1.5–2 天 |
| 集成/调优/验收 | 0.5–1 天 |
| **合计** | **3.5–5.5 人日**（比方案 A 多约 1–1.5 天） |

### 11.9 实现前需确认

1. 标量模式的水面高度：用 `water_surface`（Z）的 3D 水面（推荐，与 twoWater 一致）还是平铺在地形/二维平面？
2. 流场形态：粒子流（同 twoWater UV 粒子，推荐）还是矢量箭头/流向线？
3. U/V 色带：发散色带（蓝-白-红，0 居中，推荐）还是沿用顺序色带？
4. 三角网网格线：默认显示（推荐，体现「三角网格」）还是默认关闭可开？
5. 接入方式：改造现有 twoWater 页面（加「栅格/三角网」切换）还是新建独立路由页面（如 `#/cesiumLast/Water/WaterMesh`）？
