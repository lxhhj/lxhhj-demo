import * as C from 'cesium'
import {type Building, type Floor, worldToLocal} from './building'

export const modes = {
  '① Entity 拉伸面': 'entity',
  '② 分类单体化': 'classification',
  '③ CustomShader 染色': 'shader',
  '④ Primitive 批量': 'batch',
  '⑥ 深度拾取 · 动态分类': 'dynamic'
} as const
export type Mode = typeof modes[keyof typeof modes]
export interface Renderer {
  pick(point: C.Cartesian2): number
  paint(id: number, color: C.Color): void
  destroy(): void
}

const idle = C.Color.WHITE.withAlpha(0.004) // 保留代理面的拾取通道

function instance(building: Building, floor: Floor, color: C.Color) {
  return new C.GeometryInstance({
    id: floor,
    geometry: new C.PolygonGeometry({
      polygonHierarchy: building.hierarchy, height: floor.bottom, extrudedHeight: floor.top,
      vertexFormat: C.PerInstanceColorAppearance.FLAT_VERTEX_FORMAT
    }),
    attributes: {color: C.ColorGeometryInstanceAttribute.fromColor(color)}
  })
}

function classification(building: Building, floor: Floor, color: C.Color, allowPicking: boolean) {
  return new C.ClassificationPrimitive({
    geometryInstances: instance(building, floor, color),
    classificationType: C.ClassificationType.CESIUM_3D_TILE,
    asynchronous: false, allowPicking
  })
}

function entities(viewer: C.Viewer, building: Building): Renderer {
  const source = new C.CustomDataSource('楼层 · Entity')
  const colors = building.floors.map(floor => {
    const material = new C.ColorMaterialProperty(idle)
    source.entities.add({
      id: String(floor.id), name: `${floor.id}F`,
      polygon: {hierarchy: building.hierarchy, height: floor.bottom, extrudedHeight: floor.top, material}
    })
    return material.color as C.ConstantProperty
  })
  let disposed = false
  viewer.dataSources.add(source).then(() => {
    if (disposed && !viewer.isDestroyed()) viewer.dataSources.remove(source, true)
  })
  let last = 0
  return {
    pick(point) {
      const e = viewer.scene.pick(point)?.id
      return e instanceof C.Entity && source.entities.contains(e) ? Number(e.id) : 0
    },
    paint(id, color) {
      if (last && last !== id) colors[last - 1].setValue(idle)
      if (id) colors[id - 1].setValue(color)
      last = id
    },
    destroy() {
      disposed = true
      if (!viewer.isDestroyed()) viewer.dataSources.remove(source, true)
    }
  }
}

// ② 每层独立分类，④ 所有层合成一个批次。两者都只改上一次和本次命中的实例属性。
function instances(viewer: C.Viewer, building: Building, batch: boolean): Renderer {
  const {scene} = viewer
  const group = scene.primitives.add(new C.PrimitiveCollection())
  const {floors} = building
  const primitives: (C.Primitive | C.ClassificationPrimitive)[] = []
  if (batch) {
    const all = group.add(new C.Primitive({
      geometryInstances: floors.map(f => instance(building, f, idle)),
      appearance: new C.PerInstanceColorAppearance({flat: true, translucent: true, closed: true}),
      asynchronous: false
    }))
    for (const floor of floors) primitives[floor.id] = all
  } else {
    // 同一个 ClassificationPrimitive 不支持给相邻分类体指定不同的初始颜色。
    for (const floor of floors) primitives[floor.id] = group.add(classification(building, floor, C.Color.TRANSPARENT, true))
  }
  let last = 0
  let dirty = false
  let pending = C.Color.TRANSPARENT
  function update(id: number, color: C.Color) {
    const primitive = primitives[id]
    if (!primitive.ready) {
      dirty = true
      return
    }
    const attrs = primitive.getGeometryInstanceAttributes(floors[id - 1])
    attrs.color = C.ColorGeometryInstanceAttribute.toValue(color)
  }
  const ready = scene.postRender.addEventListener(() => {
    if (!dirty || !last) return
    dirty = false
    update(last, pending)
    scene.requestRender()
  })
  return {
    pick(point) {
      if (batch) {
        const ray = viewer.camera.getPickRay(point)
        if (!ray || !C.IntersectionTests.raySphere(ray, building.bounds)) return 0
      }
      const hit = scene.pick(point)?.id
      return hit && floors[hit.id - 1] === hit ? hit.id : 0
    },
    paint(id, color) {
      if (last && last !== id) update(last, batch ? idle : C.Color.TRANSPARENT)
      last = id
      pending = color
      if (id) update(id, color)
    },
    destroy() {
      ready()
      if (!viewer.isDestroyed()) scene.primitives.remove(group)
    }
  }
}

function surfacePick(scene: C.Scene, tileset: C.Cesium3DTileset, building: Building, point: C.Cartesian2) {
  const hit = scene.pick(point, 1, 1)
  if (hit?.primitive !== tileset && hit?.tileset !== tileset) return 0
  const world = scene.pickPosition(point)
  return world ? building.floorAt(world) : 0
}

function shaderMode(viewer: C.Viewer, tileset: C.Cesium3DTileset, building: Building): Renderer {
  const scene = viewer.scene
  // 先在 CPU 以双精度合成眼空间 → 局部坐标矩阵，避免在片元里相减两个地心坐标。
  const eyeToLocal = new C.Matrix4()
  const edges = building.ring.map((a, i) => {
    const b = building.ring[(i + 1) % building.ring.length]
    return `if (crosses(p.xy, vec2(${a.x.toFixed(5)}, ${a.y.toFixed(5)}), vec2(${b.x.toFixed(5)}, ${b.y.toFixed(5)}))) inside = !inside;`
  }).join('\n')
  const shader = new C.CustomShader({
    uniforms: {
      u_eyeToLocal: {type: C.UniformType.MAT4, value: eyeToLocal},
      u_interval: {type: C.UniformType.VEC2, value: new C.Cartesian2()},
      u_tint: {type: C.UniformType.VEC4, value: new C.Cartesian4()}
    },
    fragmentShaderText: `
      bool crosses(vec2 p, vec2 a, vec2 b) {
        if ((a.y > p.y) == (b.y > p.y)) return false;
        return p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x;
      }
      void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
        if (u_tint.a <= 0.0) return;
        vec3 p = (u_eyeToLocal * vec4(fsInput.attributes.positionEC, 1.0)).xyz;
        if (p.z < u_interval.x || p.z > u_interval.y) return;
        bool inside = false;
        ${edges}
        if (inside) material.diffuse = mix(material.diffuse, u_tint.rgb, u_tint.a);
      }`
  })
  const setView = () => shader.setUniform('u_eyeToLocal', C.Matrix4.multiply(worldToLocal, viewer.camera.inverseViewMatrix, eyeToLocal))
  setView()
  const remove = scene.preRender.addEventListener(setView)
  tileset.customShader = shader
  return {
    pick: p => surfacePick(scene, tileset, building, p),
    paint(id, color) {
      const f = building.floors[id - 1]
      if (f) shader.setUniform('u_interval', new C.Cartesian2(f.bottom, f.top))
      shader.setUniform('u_tint', new C.Cartesian4(color.red, color.green, color.blue, f ? color.alpha : 0))
    },
    destroy() {
      remove()
      if (!tileset.isDestroyed()) tileset.customShader = undefined
      shader.destroy()
    }
  }
}

function dynamic(viewer: C.Viewer, tileset: C.Cesium3DTileset, building: Building): Renderer {
  const {scene} = viewer
  let current: C.ClassificationPrimitive | undefined
  function clear() {
    if (current && !viewer.isDestroyed()) scene.primitives.remove(current)
    current = undefined
  }
  return {
    pick(point) {
      // 1.132 中禁用分类体的拾取仍会遮住底层 ID。仅在同步拾取通道暂时隐藏它。
      if (current) current.show = false
      try {
        return surfacePick(scene, tileset, building, point)
      } finally {
        if (current) current.show = true
      }
    },
    paint(id, color) {
      clear()
      // 只创建当前命中的楼层。
      if (id) current = scene.primitives.add(classification(building, building.floors[id - 1], color, false))
    },
    destroy: clear
  }
}

export function createRenderer(mode: Mode, viewer: C.Viewer, tileset: C.Cesium3DTileset, building: Building): Renderer {
  switch (mode) {
    case 'entity': return entities(viewer, building)
    case 'classification': return instances(viewer, building, false)
    case 'batch': return instances(viewer, building, true)
    case 'shader': return shaderMode(viewer, tileset, building)
    case 'dynamic': return dynamic(viewer, tileset, building)
  }
}
