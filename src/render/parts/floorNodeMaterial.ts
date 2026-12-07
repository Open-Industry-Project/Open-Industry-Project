import { Color, Matrix3, Vector2, Vector3 } from 'three'
import type { MeshStandardMaterial, Texture } from 'three'
import { MeshStandardNodeMaterial } from 'three/webgpu'
import type { Node } from 'three/webgpu'
import { abs, cameraPosition, clamp, color, float, fract, fwidth, log2, max, min, mix, positionWorld, pow, select, smoothstep, texture, uniform, uv, vec2, vec3 } from 'three/tsl'
import { FLOOR_FRESNEL_CAP, FLOOR_GLOSS, FLOOR_GRAIN, FLOOR_LAMP_FADE, FLOOR_LAMP_RADIANCE, FLOOR_LAMP_SPREAD, fillFloorLampSlot, floorLampBlank } from './building'
import type { FloorLampSlot, FloorMacro } from './building'

type Scalar = Node<'float'>

/** one axis of a saw-cut joint's coverage, box-filtered by the pixel's footprint (building.ts floorMaterial) */
function jointCoverage(p: Scalar, m: FloorMacro): Scalar {
  const d = abs(fract(p.div(m.jointSpacing).add(0.5)).sub(0.5)).mul(m.jointSpacing)
  const w = max(fwidth(p), float(1e-4))
  return clamp(float(m.jointWidth / 2).sub(d).div(w).add(0.5), 0, 1).mul(min(float(1), float(m.jointWidth).div(w)))
}

/**
 * WebGPU TSL twin of the building floor's material (floorMaterial in building.ts), which patches the
 * same math into GLSL on the WebGL path: the slab tile times its tint, times two samples of the macro cloud at
 * periods that share no common repeat, darkened along the saw-cut joints. Each sample is scaled 2x so the
 * texture's mid grey is neutral.
 * Scalars only off the samples: a chained swizzle of a sample hits a Tint lowering bug on some Dawn backends.
 */
export function createFloorNodeMaterial(map: Texture, macro: Texture, tint: number, m: FloorMacro): MeshStandardMaterial {
  const mat = new MeshStandardNodeMaterial()
  const p = uv().mul(m.metresPerUv)
  const cs = float(Math.cos(m.turn))
  const sn = float(Math.sin(m.turn))
  const turned = vec2(p.x.mul(cs).sub(p.y.mul(sn)), p.x.mul(sn).add(p.y.mul(cs)))
  const a = texture(macro, p.div(m.periodA)).x
  const b = texture(macro, turned.div(m.periodB)).x
  const j = max(jointCoverage(p.x, m), jointCoverage(p.y, m))
  const cloud = a.mul(b).mul(4)
  const shade = cloud.mul(float(1).sub(j.mul(m.jointDarken)))
  // the sealed slab: the tile blended toward its own average, which its smallest mip level holds
  const tile = mix(texture(map, uv()).level(float(20)).xyz, texture(map, uv()).xyz, FLOOR_GRAIN)
  mat.colorNode = tile.mul(color(new Color(tint))).mul(shade)

  // the lamps' reflection, the same math as building.ts lampGlsl (building.ts FloorLampSlot)
  const uInv = uniform(new Vector2(1, 1))
  const q = vec2(p.y, p.x.negate())
  const uTurn = uniform(new Matrix3())
  const uLamp = uniform(new Vector3(0, 0, FLOOR_LAMP_RADIANCE))
  const incident = positionWorld.sub(cameraPosition).normalize()
  const mirrored = uTurn.mul(vec3(incident.x, incident.y.negate(), incident.z))
  const up = max(mirrored.y, float(0.001))
  const travel = uLamp.x.div(up)
  const lampUv = q.add(vec2(mirrored.x, mirrored.z).mul(travel)).mul(uInv)
  const lampMap = texture(floorLampBlank(), lampUv).level(log2(float(1).add(travel.mul(uLamp.y))))
  const inside = select(
    lampUv.x.greaterThan(0).and(lampUv.y.greaterThan(0)).and(lampUv.x.lessThan(1)).and(lampUv.y.lessThan(1)).and(mirrored.y.greaterThan(0.001)).and(uLamp.x.greaterThan(0)),
    float(1),
    float(0),
  )
  const gloss = float(FLOOR_GLOSS.min).add(smoothstep(FLOOR_GLOSS.cloudLow, FLOOR_GLOSS.cloudHigh, cloud).mul(FLOOR_GLOSS.range)).mul(float(1).sub(j))
  const fresnel = min(float(FLOOR_FRESNEL_CAP), float(0.04).add(pow(float(1).sub(up), 5).mul(0.96))).mul(float(1).sub(smoothstep(FLOOR_LAMP_FADE.from, FLOOR_LAMP_FADE.to, up)))
  mat.emissiveNode = vec3(1, 0.96, 0.88).mul(uLamp.z.mul(lampMap.y).mul(fresnel).mul(gloss).mul(inside))

  const slot: FloorLampSlot = {
    set(tex, lengthM, widthM, lamps) {
      lampMap.value = tex
      uInv.value.set(1 / lengthM, 1 / widthM)
      uTurn.value.copy(lamps.turn)
      uLamp.value.x = lamps.height
      uLamp.value.y = FLOOR_LAMP_SPREAD / lamps.cell
    },
  }
  mat.userData.floorLamps = slot
  fillFloorLampSlot(slot)
  return mat as unknown as MeshStandardMaterial
}
