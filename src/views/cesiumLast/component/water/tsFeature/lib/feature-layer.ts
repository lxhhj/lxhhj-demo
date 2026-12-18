import * as C from 'cesium'
import {frameAt, type Feature, type Series, type Source} from './feature-data'
import {buildGeometry, modelMatrix} from './geometry'
import {vertex, fragment} from './shaders'

export class FeatureLayer {
  private command: C.DrawCommand
  private texture: C.Texture
  private pixels: Float32Array
  private picks: Array<{destroy(): void}> = []
  private last = -1
  private series!: Series
  private fraction = 0
  private destroyed = false
  selected = -1
  show = false

  constructor(viewer: C.Viewer, readonly key: Source, readonly features: Feature[],
              style: {size: number; width: number; upright: boolean; shape: number; steps: boolean}) {
    const context = viewer.scene.context
    const height = Math.ceil(features.length / 256)
    this.pixels = new Float32Array(height * 256 * 4)
    const mesh = buildGeometry(features, key, id => {
      const pick = context.createPickId({primitive: this, id})
      this.picks.push(pick)
      return pick.color
    })
    this.texture = new C.Texture({context, width: 256, height, flipY: false,
      pixelFormat: C.PixelFormat.RGBA, pixelDatatype: C.PixelDatatype.FLOAT,
      sampler: new C.Sampler({minificationFilter: C.TextureMinificationFilter.NEAREST,
        magnificationFilter: C.TextureMagnificationFilter.NEAREST})})
    const vertexBuffer = C.Buffer.createVertexBuffer({context, typedArray: mesh.vertices, usage: C.BufferUsage.STATIC_DRAW})
    const indexBuffer = C.Buffer.createIndexBuffer({context, typedArray: mesh.indices,
      usage: C.BufferUsage.STATIC_DRAW, indexDatatype: C.IndexDatatype.UNSIGNED_INT})
    const attributes = [[3,0],[3,3],[2,6],[1,8],[4,9]].map(([componentsPerAttribute, offset], index) => ({
      index, vertexBuffer, componentsPerAttribute, componentDatatype: C.ComponentDatatype.FLOAT,
      offsetInBytes: offset * 4, strideInBytes: mesh.stride * 4
    }))
    this.command = new C.DrawCommand({
      owner: this, modelMatrix, pass: C.Pass.TRANSLUCENT, primitiveType: C.PrimitiveType.TRIANGLES,
      vertexArray: new C.VertexArray({context, attributes, indexBuffer}), count: mesh.indices.length,
      shaderProgram: C.ShaderProgram.fromCache({context, vertexShaderSource: vertex, fragmentShaderSource: fragment,
        attributeLocations: {a_pos: 0, a_end: 1, a_corner: 2, a_id: 3, a_pick: 4}}),
      pickId: 'v_pick',
      renderState: C.RenderState.fromCache({depthTest: {enabled: true}, depthMask: false, blending: C.BlendingState.ALPHA_BLEND}),
      uniformMap: {
        u_data: () => this.texture, u_fraction: () => this.fraction, u_max: () => this.series.max,
        u_kind: () => key === 'node' ? 0 : key === 'link' ? 1 : 2,
        u_selected: () => this.selected, u_steps: () => style.steps,
        u_shape: () => key === 'node' ? style.shape : 0,
        u_size: () => key === 'node' ? style.size : style.width,
        u_angle: () => style.upright ? 0 : viewer.camera.heading
      }
    })
  }

  setData(series: Series, time: number) {
    this.series = series
    this.last = -1
    this.setTime(time)
    this.show = true
  }

  setTime(time: number) {
    const {a, b, fraction} = frameAt(time)
    this.fraction = fraction
    if (this.last === a) return
    const {stride, values} = this.series
    for (let i = 0; i < this.features.length; i++) {
      const x = values[a * stride + i], y = values[b * stride + i]
      this.pixels[i*4] = Number.isFinite(x) ? x : 0
      this.pixels[i*4+1] = Number.isFinite(y) ? y : 0
    }
    this.texture.copyFrom({source: {width: 256, height: this.pixels.length / 1024, arrayBufferView: this.pixels}})
    this.last = a
  }

  update(state: {passes: {render: boolean; pick: boolean}; commandList: C.DrawCommand[]}) {
    if (this.show && (state.passes.render || state.passes.pick)) state.commandList.push(this.command)
  }
  isDestroyed() { return this.destroyed }
  destroy() {
    if (this.destroyed) return
    this.picks.forEach(p => p.destroy())
    this.command.vertexArray.destroy()
    this.command.shaderProgram.destroy()
    this.texture.destroy()
    this.destroyed = true
  }
}
