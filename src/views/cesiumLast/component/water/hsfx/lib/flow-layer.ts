import {Cartesian2, Cartesian3, Matrix4, SceneTransforms, Viewer} from 'cesium'
import type {FloodData} from './data-source'

export const flowColors = ['#ffff00', '#ff0000', '#800080']
export const flowName = 'Vector Velocity'
const arrowRoot = `${import.meta.env.BASE_URL}hsfx/web/assets/arrow/`
export const flowArrows = {
  arrow1: arrowRoot + 'arrow1.png',
  arrow2: arrowRoot + 'arrow2.svg',
  arrow3: arrowRoot + 'arrow3.png'
}

export interface FlowStyle {
  show?: boolean
  opacity?: number
  spacing: number
  size: number
  scale: boolean
  minSize?: number
  maxSize?: number
  colorBySpeed: boolean
  color: string
  shape: string
}

type Sample = {
  x: number, y: number, east: Cartesian2, north: Cartesian2
  i: number, j: number, k: number, a: number, b: number, c: number
}

function component(frame: Float32Array, p: Sample, offset: number) {
  return frame[p.i + offset]*p.a + frame[p.j + offset]*p.b + frame[p.k + offset]*p.c
}

// 将原图的 alpha 作为遮罩，预生成色带图集，避免每帧逐箭头合成。
const tile = 128
const columns = 16
const levels = 256
function createAtlas(image: HTMLImageElement, color: string | null) {
  const atlas = document.createElement('canvas')
  atlas.width = color === null ? columns * tile : tile
  atlas.height = color === null ? levels / columns * tile : tile
  const ctx = atlas.getContext('2d')!
  const count = color === null ? levels : 1
  for (let i = 0; i < count; i++) {
    ctx.drawImage(image, i % columns * tile, Math.floor(i / columns) * tile, tile, tile)
  }
  ctx.globalCompositeOperation = 'source-in'
  if (color === null) {
    // 每一格使用相同的纯色，色标与图例共享低、中、高三个端点。
    const ramp = document.createElement('canvas')
    ramp.width = levels
    ramp.height = 1
    const r = ramp.getContext('2d')!
    const gradient = r.createLinearGradient(0.5, 0, levels - 0.5, 0)
    flowColors.forEach((stop, i) => gradient.addColorStop(i / (flowColors.length - 1), stop))
    r.fillStyle = gradient
    r.fillRect(0, 0, levels, 1)
    ctx.imageSmoothingEnabled = false
    for (let row = 0; row < levels / columns; row++) {
      // 限定 source-in 的合成区域，避免清除其他行。
      ctx.save()
      ctx.beginPath()
      ctx.rect(0, row * tile, atlas.width, tile)
      ctx.clip()
      ctx.drawImage(ramp, row * columns, 0, columns, 1, 0, row * tile, atlas.width, tile)
      ctx.restore()
    }
  } else {
    ctx.fillStyle = color
    ctx.fillRect(0, 0, tile, tile)
  }
  return atlas
}

export class FlowLayer {
  private canvas = document.createElement('canvas')
  private samples: Sample[] = []
  private remove: (() => void)[] = []
  private frames?: [Float32Array, Float32Array, number]
  private moving = false
  private spacing = 0
  private resize: ResizeObserver
  private image?: HTMLImageElement
  private source = ''
  private atlas?: HTMLCanvasElement
  private tint?: string | null

  constructor(private viewer: Viewer, private data: FloodData, private style: FlowStyle) {
    this.canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none'
    viewer.canvas.parentElement!.appendChild(this.canvas)
    this.remove.push(viewer.camera.moveStart.addEventListener(() => {
      this.moving = true
      this.canvas.hidden = true
    }), viewer.camera.moveEnd.addEventListener(() => {
      this.moving = false
      this.refresh()
    }))
    this.resize = new ResizeObserver(() => this.refresh())
    this.resize.observe(viewer.canvas)
  }

  refresh() {
    this.spacing = 0
    this.draw()
  }

  setFrame(a: Float32Array, b: Float32Array, blend: number) {
    this.frames = [a, b, blend]
    this.draw()
  }

  // 在规则屏幕格心采样网格三角形。缓存透视校正后的权重，播放时只插值速度。
  private sample(w: number, h: number) {
    const {camera, scene} = this.viewer
    const matrix = Matrix4.multiply(camera.frustum.projectionMatrix, camera.viewMatrix, new Matrix4())
    const step = this.spacing = Math.max(1, this.style.spacing)
    const cols = Math.ceil(w / step), rows = Math.ceil(h / step)
    const taken = new Uint8Array(cols * rows)
    const {positions: p, triangles} = this.data
    const screen = new Float64Array(p.length)
    for (let i = 0; i < p.length; i += 3) {
      const x = p[i], y = p[i + 1], z = p[i + 2]
      const d = matrix[3]*x + matrix[7]*y + matrix[11]*z + matrix[15]
      if (d <= 0) continue
      screen[i] = (1 + (matrix[0]*x + matrix[4]*y + matrix[8]*z + matrix[12])/d)*w/2
      screen[i+1] = (1 - (matrix[1]*x + matrix[5]*y + matrix[9]*z + matrix[13])/d)*h/2
      screen[i+2] = 1/d
    }
    this.samples = []
    for (let index = 0; index < triangles.length; index += 3) {
      const i = triangles[index]*3, j = triangles[index+1]*3, k = triangles[index+2]*3
      if (!screen[i+2] || !screen[j+2] || !screen[k+2]) continue
      const ax = screen[i], ay = screen[i+1], bx = screen[j], by = screen[j+1], cx = screen[k], cy = screen[k+1]
      const left = Math.max(0, Math.ceil(Math.min(ax,bx,cx)/step - 0.5))
      const right = Math.min(cols - 1, Math.floor(Math.max(ax,bx,cx)/step - 0.5))
      if (left > right) continue
      const top = Math.max(0, Math.ceil(Math.min(ay,by,cy)/step - 0.5))
      const bottom = Math.min(rows - 1, Math.floor(Math.max(ay,by,cy)/step - 0.5))
      const det = (by-cy)*(ax-cx) + (cx-bx)*(ay-cy)
      if (!det || top > bottom) continue
      for (let row = top; row <= bottom; row++) {
        for (let col = left; col <= right; col++) {
          const key = row*cols + col
          if (taken[key]) continue
          const x = (col+0.5)*step, y = (row+0.5)*step
          let a = ((by-cy)*(x-cx) + (cx-bx)*(y-cy))/det
          let b = ((cy-ay)*(x-cx) + (ax-cx)*(y-cy))/det
          let c = 1-a-b
          if (Math.min(a,b,c) < -1e-8) continue
          a *= screen[i+2]; b *= screen[j+2]; c *= screen[k+2]
          const sum = a+b+c
          a /= sum; b /= sum; c /= sum
          const point = new Cartesian3(p[i]*a+p[j]*b+p[k]*c, p[i+1]*a+p[j+1]*b+p[k+1]*c, p[i+2]*a+p[j+2]*b+p[k+2]*c)
          const origin = SceneTransforms.worldToWindowCoordinates(scene, point)
          if (!origin) continue
          const up = scene.globe.ellipsoid.geodeticSurfaceNormal(point)
          const east = Cartesian3.cross(Cartesian3.UNIT_Z, up, new Cartesian3())
          Cartesian3.normalize(east, east)
          const north = Cartesian3.cross(up, east, new Cartesian3())
          const offset = (axis: Cartesian3) => {
            const end = SceneTransforms.worldToWindowCoordinates(scene, Cartesian3.add(point, axis, axis))
            return end && Cartesian2.subtract(end, origin, end)
          }
          const e = offset(east), n = offset(north)
          if (!e || !n) continue
          taken[key] = 1
          this.samples.push({i: i/3*2, j: j/3*2, k: k/3*2, a, b, c, x, y, east: e, north: n})
        }
      }
    }
  }

  draw() {
    if (!this.frames || this.moving) return
    const s = this.style
    this.canvas.hidden = true
    if (s.show === false || (s.opacity ?? 1) <= 0) return
    const src = s.shape === '短箭头' ? flowArrows.arrow3 : s.shape === '长箭头' ? flowArrows.arrow2
      : flowArrows[s.shape as keyof typeof flowArrows] || s.shape || flowArrows.arrow2
    if (this.source !== src) {
      if (this.image) this.image.onload = null
      this.source = src
      this.atlas = undefined
      this.image = new Image()
      this.image.onload = () => this.draw()
      this.image.src = src
    }
    const image = this.image
    if (!image?.complete || !image.naturalWidth) return
    const tint = s.colorBySpeed ? null : s.color
    if (!this.atlas || this.tint !== tint) {
      this.atlas = createAtlas(image, tint)
      this.tint = tint
    }
    const [a, b, t] = this.frames
    const {clientWidth: w, clientHeight: h} = this.viewer.canvas
    const dpr = devicePixelRatio
    const width = Math.round(w*dpr), height = Math.round(h*dpr)
    if (this.spacing !== Math.max(1, s.spacing) || this.canvas.width !== width || this.canvas.height !== height) {
      this.sample(w, h)
      this.canvas.width = width
      this.canvas.height = height
    }
    this.canvas.hidden = false
    const ctx = this.canvas.getContext('2d')!
    ctx.resetTransform()
    ctx.clearRect(0, 0, width, height)
    ctx.globalAlpha = Math.min(1, s.opacity ?? 1)
    const [min, max] = this.data.ranges[flowName]
    const minSize = s.minSize ?? 10, maxSize = s.maxSize ?? 20
    for (const p of this.samples) {
      const u = component(a,p,0)*(1-t) + component(b,p,0)*t
      const v = component(a,p,1)*(1-t) + component(b,p,1)*t
      const speed = Math.hypot(u, v)
      if (!Number.isFinite(speed) || speed < 0.01) continue
      const ratio = max === min ? 1 : Math.max(0, Math.min(1, (speed-min)/(max-min)))
      const length = s.scale ? minSize + (maxSize-minSize)*ratio : s.size
      const height = length * image.naturalHeight / image.naturalWidth
      const idx = s.colorBySpeed ? Math.round(ratio*(levels-1)) : 0
      ctx.setTransform(dpr, 0, 0, dpr, p.x*dpr, p.y*dpr)
      ctx.rotate(Math.atan2(p.east.y*u + p.north.y*v, p.east.x*u + p.north.x*v))
      ctx.drawImage(this.atlas, idx%columns*tile, Math.floor(idx/columns)*tile, tile, tile,
        -length/2, -height/2, length, height)
    }
  }

  destroy() {
    if (this.image) this.image.onload = null
    this.atlas = undefined
    this.frames = undefined
    this.samples = []
    this.resize.disconnect()
    this.remove.forEach(off => off())
    this.canvas.remove()
  }
}
