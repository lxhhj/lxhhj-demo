export function createGrid(points: number[][]) {
  const R = 6378137
  const rad = Math.PI / 180
  const xs = points.map(([lon]) => R * lon * rad)
  const ys = points.map(([, lat]) => R * Math.asinh(Math.tan(lat * rad)))
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2
  const cy = (Math.min(...ys) + Math.max(...ys)) / 2
  const dx = (Math.max(...xs) - Math.min(...xs)) / 2
  const dy = (Math.max(...ys) - Math.min(...ys)) / 2
  const radius = Math.min(dx, dy)

  // 复用原 Worker 的等比归一化，避免 GPU 在千万米量级坐标上损失精度。
  const stations = {
    x: xs.map(x => (x - cx) / radius),
    y: ys.map(y => (y - cy) / radius),
  }

  function projectedGrid(split: number) {
    if (!Number.isInteger(split) || split < 10 || split > 200) throw new RangeError('网格精度须为 10–200 的整数')
    // 站点范围中心扩展 1.5 倍，短边恰好 split 格，长边向东或北补足整格。
    const width = Math.ceil(dx / radius * split)
    const height = Math.ceil(dy / radius * split)
    const llCorner = [-1.5 * dx / radius, -1.5 * dy / radius]
    return { width, height, llCorner, cellSize: 3 / split }
  }

  function gridFor(split: number) {
    const { width, height, llCorner, cellSize } = projectedGrid(split)
    const [x, y] = llCorner
    const lon = (u: number) => (cx + u * radius) / R / rad
    const lat = (v: number) => Math.atan(Math.sinh((cy + v * radius) / R)) / rad
    return { stations, llCorner, cellSize, west: lon(x), south: lat(y), east: lon(x + width * cellSize), north: lat(y + height * cellSize), width, height }
  }
  return gridFor
}

export type Grid = ReturnType<ReturnType<typeof createGrid>>
