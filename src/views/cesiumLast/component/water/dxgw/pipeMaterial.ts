import {Color, Event, Material, type MaterialProperty} from 'cesium'
import {pipeCoverage} from './pipeCoverage'

const type = 'TrpsPipeEdge'
// Cesium 1.132 的 Entity 按材质名创建实例，注册入口未包含在公开类型中。
const cache = (Material as typeof Material & {
  _materialCache: {addMaterial(name: string, definition: object): void}
})._materialCache
cache.addMaterial(type, {
  fabric: {
    type,
    uniforms: {pipeColor: Color.WHITE, pipeWidth: 2},
    source: `
      ${pipeCoverage}
      czm_material czm_getMaterial(czm_materialInput inputData) {
        czm_material material = czm_getDefaultMaterial(inputData);
        float lateral = (inputData.st.t - 0.5) * (pipeWidth + 2.0);
        float coverage = pipeCoverage(lateral, pipeWidth * 0.5);
        if (coverage <= 0.0) discard;
        material.diffuse = czm_gammaCorrect(pipeColor.rgb);
        material.alpha = pipeColor.a * coverage;
        return material;
      }`
  },
  translucent: true
})

export class PipeMaterialProperty implements MaterialProperty {
  readonly isConstant = true
  readonly definitionChanged = new Event()
  constructor(private readonly color: Color, private readonly width: number) {}

  getType() { return type }
  getValue(_time?: unknown, result: Record<string, unknown> = {}) {
    result.pipeColor = this.color
    result.pipeWidth = this.width
    return result
  }
  equals(other?: unknown) {
    return other instanceof PipeMaterialProperty && this.width === other.width && Color.equals(this.color, other.color)
  }
}
