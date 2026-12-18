import polygons from '../../../../arcgis/component/main/tsKriging/data/kriging-clip-polygon.json'
import county from '../../../../arcgis/component/main/tsKriging/data1/gonganCounty20250312.json'
import cells from '../../../../arcgis/component/main/tsKriging/data1/grid20240326.json'
import gnssBounds from '../../../../arcgis/component/main/tsKriging/data2/bounds.json'
import {data as records} from '../../../../arcgis/component/main/tsKriging/data2/point.js'
import bounds from '../../../../arcgis/component/main/tsKriging/data3/bounds.json'
import {createGrid} from './grid'

const samplePoints = [
  [112.399200289, 36.9491050183],
  [112.549136249, 37.1006417175],
  [112.549669829, 37.199354004],
  [112.350644516, 36.9987279515],
  [112.550203409, 37.0499516245],
  [112.449890382, 37.1001081376],
  [112.601427082, 37.2004211638],
  [112.499513316, 37.1497310708],
  [112.501647635, 36.9997951113],
  [112.449890382, 36.9507057581],
  [112.500046896, 37.0995745577],
  [112.399733869, 37.0494180445],
  [112.599292762, 37.0995745577],
  [112.651583595, 37.2009547438],
  [112.548602669, 37.1497310708],
  [112.600893502, 37.1491974909],
  [112.450957542, 36.9997951113],
  [112.649982855, 37.1491974909],
  [112.450423962, 37.0494180445],
  [112.448823223, 37.1502646507],
  [112.500046896, 37.1998875839],
  [112.500580476, 37.0499516245],
  [112.450423962, 37.1998875839],
]

// data3 的站点顺序与观测值一一对应。仅引用 GeoJSON，不加载 ArcGIS 模块。
const fixedPoints: number[][] = [
  [109.473, 26.786], [109.574, 26.786], [109.674, 26.786], [109.775, 26.786], [109.876, 26.786],
  [109.271, 26.696], [109.372, 26.696], [109.473, 26.696], [109.573, 26.696], [109.674, 26.696], [109.775, 26.696], [109.875, 26.696], [109.976, 26.696],
  [109.372, 26.606], [109.473, 26.606], [109.573, 26.606], [109.674, 26.606], [109.774, 26.606], [109.875, 26.606],
  [109.372, 26.516], [109.472, 26.516], [109.573, 26.516], [109.673, 26.516], [109.774, 26.516], [109.874, 26.516],
  [109.271, 26.426], [109.372, 26.426], [109.472, 26.426], [109.573, 26.426], [109.673, 26.426], [109.774, 26.426], [109.874, 26.426],
  [109.271, 26.336], [109.372, 26.336], [109.472, 26.336], [109.572, 26.336], [109.673, 26.336], [109.773, 26.336],
  [109.372, 26.246], [109.472, 26.246], [109.572, 26.246],
]
const observed = [
  0, 0, 0.32, 1.33, 0, 0, 0, 0.24, 0.21, 0.08, 3.54, 0.27, 0, 0, 1.6, 0.29, 0, 0, 0,
  0, 0.09, 0.08, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0.08, 0, 1.13, 0, 0, 0, 0, 0.13, 0.08,
]

function hourly(start: number, count: number) {
  return Array.from({length: count}, (_, i) => start + i * 3600000)
}

function dataset(points: number[][], rings: number[][][], times: number[], frames: number[][]) {
  return {points, rings, times, frames, gridFor: createGrid(points)}
}

// 和原版一样每小时随机采样一次，播放、拖动和切回时复用同一帧。
function randomSeries(points: number[][], rings: number[][][]) {
  const times = hourly(new Date(2020, 0, 1, 8).getTime(), 72)
  return dataset(points, rings, times, times.map(() => points.map(() => Math.random() * 11)))
}

type Reading = {devCode: string, longitude: number, latitude: number, value: number}
// 原版使用左闭右开的一天；按设备编号对齐，避免记录顺序改变导致站点错位。
const byHour = new Map<number, Reading[]>()
for (const record of records as Record<string, Reading[]>[]) {
  const [hour, rows] = Object.entries(record)[0]
  byHour.set(new Date(hour.replace(' ', 'T') + ':00:00').getTime(), rows)
}
const times = hourly(new Date(2025, 7, 25, 15).getTime(), 24)
const devices = byHour.get(times[0])!
const gnssFrames = times.map(time => {
  const values = new Map(byHour.get(time)?.map(row => [row.devCode, row.value]))
  return devices.map(device => values.get(device.devCode) ?? NaN)
})

export const datasets = {
  data: randomSeries(samplePoints, polygons.features.flatMap(f => f.geometry.coordinates)),
  data1: randomSeries(cells.features.map(({properties: p}) => [p.longitude, p.latitude]),
    county.features.flatMap(f => f.geometry.coordinates.flat())),
  data2: dataset(devices.map(p => [p.longitude, p.latitude]), gnssBounds.features.flatMap(f => f.geometry.coordinates), times, gnssFrames),
  data3: dataset(fixedPoints, bounds.features.flatMap(f => f.geometry.coordinates.flat()), times, times.map(() => observed))
}
export type DatasetKey = keyof typeof datasets
export type Dataset = typeof datasets[DatasetKey]

export function dataGetter(source: Dataset, index: number, simulate: boolean) {
  if (!simulate || source !== datasets.data3) return source.frames[index]
  // 模拟雨团沿椭圆移动，循环播放时相邻两帧的相位差保持一致。
  const phase = 2 * Math.PI * index / times.length
  const lon = 109.6 + 0.22 * Math.cos(phase)
  const lat = 26.52 + 0.16 * Math.sin(phase)
  return fixedPoints.map(([x, y], i) => observed[i] + 9 * Math.exp(-((x - lon) ** 2 + (y - lat) ** 2) / 0.025))
}

export const breaks = [
  '26,152,80', '102,189,99', '166,217,106', '217,239,139', '255,255,191',
  '254,224,139', '253,174,97', '244,109,67', '215,48,39', '165,0,38',
].map((rgb, i) => ({ min: i + 1, max: i === 9 ? 15 : i + 2, color: `rgba(${rgb},0.8)` }))

// 原渐变色带的偏移量，值域为 [0, 11]。
export const stops = [
  'transparent', '#1a9850', '#66bd63', '#a6d96a', '#d9ef8b',
  '#ffffbf', '#fee08b', '#fdae61', '#f46d43', '#d73027',
].map((color, i) => ({ value: i / 10, color }))
