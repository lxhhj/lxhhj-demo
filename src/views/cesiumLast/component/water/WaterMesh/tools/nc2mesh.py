#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
NC(非结构三角网格, 二维水动力) → WaterMesh 数据包 转换脚本

用法:
    python nc2mesh.py --nc D:/path/to/110901.nc --out ../data/110901 --name 110901

依赖: numpy, netCDF4, pyproj  (pip install numpy netCDF4 pyproj)

输入 NC 约定 (110901.nc 实测):
    dims: time, vertices, triangles, tri_point=3
    vars: vertices(float64 N×3, x/y 为 EPSG:4547 投影米, z 全 0)
          triangles(int32 M×3, 0-based)
          time_stamp(str[T], 'ddMMMyyyy HH:mm:ss')
          water_depth / water_surface / vx_values / vy_values (float32 T×N, NaN=干)

输出 (默认写到同模块 data/<name>/):
    mesh.bin    'TWMESH01' + uint32 vertexCount + uint32 triangleCount
                + float64 lonlat[2N] (WGS84) + uint32 triangles[3M]
    frames.bin  逐帧: uint32 wetCount + uint32 indices[wet]
                + float32 H[wet], Z[wet], U[wet], V[wet]  (小端)
    lookup.bin  float32 RGBA grid[H*W*4] (triId, w0, w1, w2), row 0 = 南(最小 y)
    seeds.bin   uint32 顶点号列表(任意帧为湿的顶点并集), 供粒子流重生
    meta.json   元数据
"""
import argparse
import datetime as dt
import json
import os
import struct
import sys

import numpy as np

try:
    import netCDF4 as nc
    from pyproj import Transformer
except ImportError as e:
    sys.exit("缺少依赖: %s (pip install numpy netCDF4 pyproj)" % e)

# 目标 5m 网格 (与 mesh 分辨率匹配; origin 对齐 5m 并完整包住 mesh bbox)
GRID_CELLSIZE = 5.0
GRID_ORIGIN = (402090.0, 2853910.0)
GRID_W, GRID_H = 386, 767

# 顶点值纹理排布 (前端 texelFetch: col = idx % VTEX_W, row = idx / VTEX_W)
VTEX_W = 512
VTEX_H = 363  # ceil(185741 / 512)

MONTHS = {m: i + 1 for i, m in enumerate(
    ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'])}


def parse_ts(s: str) -> dt.datetime:
    # "01JUL2006 00:00:00"
    date, time = s.strip().split(' ')
    day = int(date[:2])
    mon = MONTHS[date[2:5].upper()]
    year = int(date[5:])
    hh, mm, ss = [int(x) for x in time.split(':')]
    return dt.datetime(year, mon, day, hh, mm, ss)


def build_lookup(verts_xy: np.ndarray, tris: np.ndarray, lonlat: np.ndarray, inv_tr, bbox):
    """在 bbox 经纬度 UV 网格上建查表: 每格 (triangleId, w0, w1, w2)。
    - 粒子/渲染的 UV 定义: u=(lon-west)/(east-west), v=(lat-south)/(north-south) (与前端 a_uv、seedUV 一致)
    - 每格中心先由 UV → 经纬度 → EPSG:4547 投影坐标, 再做三角形定位(消除投影收敛导致的几十米错位)
    - row 0 = 南(最小 lat); 点落在多个三角形(公共边)时取第一个
    """
    cs = GRID_CELLSIZE
    ox, oy = GRID_ORIGIN
    W, H = GRID_W, GRID_H
    west, south, east, north = bbox['west'], bbox['south'], bbox['east'], bbox['north']
    dLon, dLat = east - west, north - south

    # 1) UV 网格中心 → 经纬度 → EPSG:4547 投影坐标
    gy, gx = np.meshgrid(np.arange(H, dtype=np.float64), np.arange(W, dtype=np.float64), indexing='ij')
    u = (gx + 0.5) / W
    v = (gy + 0.5) / H
    lon = west + u * dLon
    lat = south + v * dLat
    cx, cy = inv_tr.transform(lon.ravel(), lat.ravel())
    cx = np.asarray(cx, dtype=np.float64)
    cy = np.asarray(cy, dtype=np.float64)
    ncell = W * H
    cells_all = np.arange(ncell, dtype=np.int32)

    # 2) 桶索引: 按投影坐标落入的 5m 桶
    bx = np.clip(np.floor((cx - ox) / cs).astype(np.int32), 0, W - 1)
    by = np.clip(np.floor((cy - oy) / cs).astype(np.int32), 0, H - 1)
    bucket = by * W + bx
    order = np.argsort(bucket, kind='stable')
    bucket_sorted = bucket[order]
    uniq, start_idx, counts = np.unique(bucket_sorted, return_index=True, return_counts=True)
    # map bucket id -> slice in sorted arrays
    bucket_lookup = dict(zip(uniq.tolist(), zip(start_idx.tolist(), counts.tolist())))

    M = tris.shape[0]
    va = verts_xy[tris[:, 0]]
    vb = verts_xy[tris[:, 1]]
    vc = verts_xy[tris[:, 2]]
    tminx = np.minimum(np.minimum(va[:, 0], vb[:, 0]), vc[:, 0])
    tmaxx = np.maximum(np.maximum(va[:, 0], vb[:, 0]), vc[:, 0])
    tminy = np.minimum(np.minimum(va[:, 1], vb[:, 1]), vc[:, 1])
    tmaxy = np.maximum(np.maximum(va[:, 1], vb[:, 1]), vc[:, 1])
    tx0 = np.clip(np.floor((tminx - ox) / cs).astype(np.int32), 0, W - 1)
    tx1 = np.clip(np.floor((tmaxx - ox) / cs).astype(np.int32), 0, W - 1)
    ty0 = np.clip(np.floor((tminy - oy) / cs).astype(np.int32), 0, H - 1)
    ty1 = np.clip(np.floor((tmaxy - oy) / cs).astype(np.int32), 0, H - 1)

    # 3) 生成 (cell, tri) 候选对: 三角形 bbox 桶内的所有 cell
    pair_cell = []
    pair_tri = []
    for t in range(M):
        x0, x1, y0, y1 = int(tx0[t]), int(tx1[t]), int(ty0[t]), int(ty1[t])
        for bky in range(y0, y1 + 1):
            row = bky * W
            for bkx in range(x0, x1 + 1):
                hit = bucket_lookup.get(row + bkx)
                if not hit:
                    continue
                st, cnt = hit
                cc = order[st:st + cnt]
                pair_cell.extend(cc.tolist())
                pair_tri.extend([t] * cnt)
    pair_cell = np.asarray(pair_cell, dtype=np.int32)
    pair_tri = np.asarray(pair_tri, dtype=np.int32)
    print('[lookup] candidate pairs:', pair_cell.size)

    n_inside = 0
    out_cell = []
    out_tri = []
    out_w = []
    chunk = 400000
    for s0 in range(0, pair_cell.size, chunk):
        e = min(s0 + chunk, pair_cell.size)
        pc = pair_cell[s0:e]; pt = pair_tri[s0:e]
        px = cx[pc]; py = cy[pc]
        ax = va[pt, 0]; ay = va[pt, 1]
        bxx = vb[pt, 0]; byy = vb[pt, 1]
        cxx = vc[pt, 0]; cyy = vc[pt, 1]
        den = (byy - cyy) * (ax - cxx) + (cxx - bxx) * (ay - cyy)
        ok_den = np.abs(den) > 1e-12
        inv = np.where(ok_den, 1.0 / np.where(ok_den, den, 1.0), 0.0)
        w0 = ((byy - cyy) * (px - cxx) + (cxx - bxx) * (py - cyy)) * inv
        w1 = ((cyy - ay) * (px - cxx) + (ax - cxx) * (py - cyy)) * inv
        w2 = 1.0 - w0 - w1
        inside = ok_den & (w0 >= -1e-6) & (w1 >= -1e-6) & (w2 >= -1e-6)
        idx = np.nonzero(inside)[0]
        if idx.size:
            n_inside += idx.size
            out_cell.append(pc[idx]); out_tri.append(pt[idx])
            out_w.append(np.stack([w0[idx], w1[idx], w2[idx]], axis=1))
    print('[lookup] inside pairs:', n_inside)

    lookup = np.zeros((H, W, 4), dtype=np.float32)
    flat = lookup.reshape(-1, 4)  # (cell, 分量) 扁平视图
    flat[:, 0] = -1.0  # triId = -1 => 不在网格内
    if n_inside:
        cells = np.concatenate(out_cell)
        tris_i = np.concatenate(out_tri)
        ws = np.concatenate(out_w, axis=0)
        _, first = np.unique(cells, return_index=True)
        cells = cells[first]; tris_i = tris_i[first]; ws = ws[first]
        flat[cells, 0] = tris_i.astype(np.float32)
        flat[cells, 1] = ws[:, 0]
        flat[cells, 2] = ws[:, 1]
        flat[cells, 3] = ws[:, 2]
        print('[lookup] covered cells:', cells.size, '/', W * H)
    return lookup


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--nc', required=True, help='输入 NC 文件')
    ap.add_argument('--out', required=True, help='输出目录 (data/<name>)')
    ap.add_argument('--name', default='', help='数据包名称(默认取输出目录名)')
    args = ap.parse_args()

    out_dir = os.path.abspath(args.out)
    os.makedirs(out_dir, exist_ok=True)
    name = args.name or os.path.basename(out_dir.rstrip('/\\'))

    print('[read]', args.nc)
    ds = nc.Dataset(args.nc, 'r')
    v = ds.variables
    verts = np.asarray(v['vertices'][:], dtype=np.float64)          # N x 3
    tris = np.asarray(v['triangles'][:], dtype=np.int32)            # M x 3
    ts_raw = [str(x) for x in v['time_stamp'][:]]
    T = len(ts_raw)
    N = verts.shape[0]
    M = tris.shape[0]
    print('  vertices=%d triangles=%d time=%d' % (N, M, T))
    assert tris.min() >= 0 and tris.max() < N, 'triangle index out of range'

    # 时间: 相对秒 (相对首帧)
    dts = [parse_ts(s) for s in ts_raw]
    times = [round((d - dts[0]).total_seconds(), 2) for d in dts]

    # 坐标 EPSG:4547 -> WGS84
    tr = Transformer.from_crs('EPSG:4547', 'EPSG:4326', always_xy=True)
    lon, lat = tr.transform(verts[:, 0], verts[:, 1])
    lonlat = np.stack([np.asarray(lon), np.asarray(lat)], axis=1).astype(np.float64)

    # ---- mesh.bin ----
    mesh_path = os.path.join(out_dir, 'mesh.bin')
    with open(mesh_path, 'wb') as f:
        f.write(b'TWMESH01')
        f.write(struct.pack('<II', N, M))
        f.write(lonlat.tobytes(order='C'))
        f.write(tris.astype('<u4').tobytes(order='C'))
    print('[write] mesh.bin %.2f MB' % (os.path.getsize(mesh_path) / 1048576))

    # ---- frames.bin + 统计 ----
    H_arr = v['water_depth']; Z_arr = v['water_surface']
    U_arr = v['vx_values']; V_arr = v['vy_values']
    frames_meta = []
    all_vals = {'H': [], 'Z': [], 'U': [], 'V': [], 'Vel': []}
    union_wet = np.zeros(N, dtype=bool)
    offset = 0
    with open(os.path.join(out_dir, 'frames.bin'), 'wb') as f:
        for ti in range(T):
            Hf = np.asarray(H_arr[ti], dtype=np.float32)
            Zf = np.asarray(Z_arr[ti], dtype=np.float32)
            Uf = np.asarray(U_arr[ti], dtype=np.float32)
            Vf = np.asarray(V_arr[ti], dtype=np.float32)
            wet = np.isfinite(Hf) & np.isfinite(Zf) & np.isfinite(Uf) & np.isfinite(Vf)
            idxs = np.nonzero(wet)[0].astype(np.uint32)
            n = idxs.size
            h = Hf[idxs]; z = Zf[idxs]; u = Uf[idxs]; vv = Vf[idxs]
            if n:
                union_wet[idxs] = True
                all_vals['H'].append(h); all_vals['Z'].append(z)
                all_vals['U'].append(u); all_vals['V'].append(vv)
                all_vals['Vel'].append(np.sqrt(u * u + vv * vv))
            # 头部 + 索引 + 4 个值数组
            f.write(struct.pack('<I', n))
            f.write(idxs.astype('<u4').tobytes())
            f.write(h.astype('<f4').tobytes())
            f.write(z.astype('<f4').tobytes())
            f.write(u.astype('<f4').tobytes())
            f.write(vv.astype('<f4').tobytes())
            length = 4 + n * 4 * 5
            frames_meta.append({
                't': times[ti], 'wetCount': int(n), 'offset': offset, 'length': int(length)
            })
            offset += length
            if ti % 20 == 0:
                print('  frame %3d/%d  wet=%d' % (ti + 1, T, n))
    print('[write] frames.bin %.2f MB' % (os.path.getsize(os.path.join(out_dir, 'frames.bin')) / 1048576))

    def rng_stats(a_list, min_zero=False):
        if not a_list:
            return {'min': 0, 'max': 0, 'p95': 0, 'p97': 0, 'p99': 0}
        a = np.concatenate(a_list).astype(np.float64)
        p = np.percentile(a, [95, 97, 99])
        return {
            'min': 0.0 if min_zero else float(a.min()),
            'max': float(a.max()),
            'p95': float(p[0]), 'p97': float(p[1]), 'p99': float(p[2]),
        }

    ranges = {
        'H': rng_stats(all_vals['H'], min_zero=True),
        'Z': rng_stats(all_vals['Z']),
        'U': rng_stats(all_vals['U']),
        'V': rng_stats(all_vals['V']),
        'Vel': rng_stats(all_vals['Vel'], min_zero=True),
    }
    # U/V 有符号色带用: |value| 的 p95
    for k in ('U', 'V'):
        a = np.concatenate(all_vals[k]).astype(np.float64)
        aa = np.abs(a)
        ranges[k]['p95abs'] = float(np.percentile(aa, 95))
        ranges[k]['maxabs'] = float(aa.max())
    ranges['speed'] = dict(ranges['Vel'])
    ranges['speed']['min'] = 0.001  # 粒子 minSpeed 语义 (与 jz 一致)

    # ---- seeds.bin (任意帧为湿的顶点并集) ----
    seeds = np.nonzero(union_wet)[0].astype('<u4')
    with open(os.path.join(out_dir, 'seeds.bin'), 'wb') as f:
        f.write(seeds.tobytes())
    print('[write] seeds.bin count=%d' % seeds.size)

    # ---- lookup.bin ----
    inv_tr = Transformer.from_crs('EPSG:4326', 'EPSG:4547', always_xy=True)
    mesh_bbox = {
        'west': float(np.min(lon)), 'south': float(np.min(lat)),
        'east': float(np.max(lon)), 'north': float(np.max(lat)),
    }
    lookup = build_lookup(verts[:, :2].astype(np.float64), tris, lonlat, inv_tr, mesh_bbox)
    with open(os.path.join(out_dir, 'lookup.bin'), 'wb') as f:
        f.write(lookup.astype('<f4').tobytes(order='C'))
    print('[write] lookup.bin %.2f MB' % (os.path.getsize(os.path.join(out_dir, 'lookup.bin')) / 1048576))

    # ---- triVerts.bin ----
    # 粒子着色器用: 查表得到 triId 后, 需要该三角形的 3 个顶点号 -> RGBA32F 纹理 (v0,v1,v2,0)
    TRI_W = 512
    TRI_H = int(np.ceil(M / TRI_W))
    tri_tex = np.zeros((TRI_H, TRI_W, 4), dtype=np.float32)
    tri_flat = tri_tex.reshape(-1, 4)
    tri_flat[:M, 0] = tris[:, 0].astype(np.float32)
    tri_flat[:M, 1] = tris[:, 1].astype(np.float32)
    tri_flat[:M, 2] = tris[:, 2].astype(np.float32)
    with open(os.path.join(out_dir, 'triVerts.bin'), 'wb') as f:
        f.write(tri_tex.astype('<f4').tobytes(order='C'))
    print('[write] triVerts.bin %.2f MB (%dx%d)' % (
        os.path.getsize(os.path.join(out_dir, 'triVerts.bin')) / 1048576, TRI_W, TRI_H))

    # ---- meta.json ----
    first_valid = next((i for i, fm in enumerate(frames_meta) if fm['wetCount'] > 0), 0)
    meta = {
        'format': 'mesh',
        'version': 1,
        'name': name,
        'variables': ['H', 'Vel', 'U', 'V', 'Z'],
        'vertexCount': N,
        'triangleCount': M,
        'crs': 'EPSG:4547',
        'bbox': {
            'west': float(np.min(lon)), 'south': float(np.min(lat)),
            'east': float(np.max(lon)), 'north': float(np.max(lat)),
        },
        'center': [float((np.min(lon) + np.max(lon)) / 2), float((np.min(lat) + np.max(lat)) / 2)],
        'grid': {
            'origin': list(GRID_ORIGIN), 'cellsize': GRID_CELLSIZE,
            'width': GRID_W, 'height': GRID_H, 'rowOrder': 'south-to-north',
        },
        'vertexTex': {'width': VTEX_W, 'height': VTEX_H},
        'triTex': {'width': TRI_W, 'height': TRI_H},
        'times': times,
        'startTime': dts[0].strftime('%Y-%m-%dT%H:%M:%S'),
        'firstValidFrame': first_valid,
        'ranges': ranges,
        'frames': frames_meta,
        'seedCount': int(seeds.size),
        'files': {
            'mesh': 'mesh.bin', 'frames': 'frames.bin',
            'lookup': 'lookup.bin', 'seeds': 'seeds.bin', 'triVerts': 'triVerts.bin',
        },
    }
    with open(os.path.join(out_dir, 'meta.json'), 'w', encoding='utf-8') as f:
        json.dump(meta, f, ensure_ascii=False, indent=1)
    print('[write] meta.json  times=%d frames=%d firstValid=%d' % (T, len(frames_meta), first_valid))
    print('sample ranges:', json.dumps(ranges))
    print('[done] ->', out_dir)
    ds.close()


if __name__ == '__main__':
    main()
