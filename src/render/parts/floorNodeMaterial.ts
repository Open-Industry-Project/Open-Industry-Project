import { Color, HalfFloatType, LinearMipmapLinearFilter, Matrix3, Matrix4, Vector2, Vector3 } from 'three'
import type { CubeTexture, MeshStandardMaterial, Texture } from 'three'
import { CubeRenderTarget, MeshStandardNodeMaterial } from 'three/webgpu'
import type { Node } from 'three/webgpu'
import { abs, cameraPosition, clamp, color, cubeTexture, float, fract, fwidth, log2, max, min, mix, positionWorld, pow, select, sign, smoothstep, texture, uniform, uv, vec2, vec3, vec4 } from 'three/tsl'
import { FLOOR_FRESNEL_CAP, FLOOR_GLOSS, FLOOR_GRAIN, FLOOR_LAMP_FADE, FLOOR_LAMP_RADIANCE, FLOOR_LAMP_SPREAD, fillFloorLampSlot, floorLampBlank } from './building'
import type { FloorLampSlot, FloorMacro } from './building'

type Scalar = Node<'float'>

/**
 * Where a building's cube map (floorProbe.ts) plugs into its floor's material, kept on the material's
 * `userData.floorProbe`. `toFloor` takes world to the floor's frame, `half` is the building's half length, its
 * height and its half width, and `centre` is where the cube map was drawn from, in the floor's frame.
 */
export interface FloorProbeSlot {
  set(map: CubeTexture, toFloor: Matrix4, half: Vector3, centre: Vector3): void
}
/**
 * How the floor mirrors the building's shell. `gain` is its strength, of what the capped fresnel asks for: at
 * 0.5 and over the whole slab turned visibly paler. The blur is in mip levels of the cube map, `blurBase` where
 * the wall meets the floor and more as the mirrored ray grows longer, so a column's foot is sharper than its
 * top. With less blur the wall panels can be made out in the floor, which reads as a polished slab.
 */
export const FLOOR_PROBE = { gain: 0.4, blurBase: 1, blurPerMetre: 0.15 }
let blankProbe: CubeRenderTarget | null = null
/** a stand-in until the building is drawn. Never drawn into, and the material reads it at no strength. */
function floorProbeBlank(): CubeTexture {
  blankProbe ??= new CubeRenderTarget(4, { type: HalfFloatType, generateMipmaps: true, minFilter: LinearMipmapLinearFilter })
  return blankProbe.texture
}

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
  // Fade toward the map's edge over the width the map is blurred to here. A blurred map still holds light at
  // its edge, and cutting it there drew a straight line across the floor.
  const blurUv = float(1).add(travel.mul(uLamp.y)).mul(2 * FLOOR_LAMP_SPREAD).div(max(uLamp.y, float(1e-4))).mul(uInv)
  const edge = smoothstep(vec2(0, 0), blurUv, min(lampUv, vec2(1, 1).sub(lampUv)))
  const gloss = float(FLOOR_GLOSS.min).add(smoothstep(FLOOR_GLOSS.cloudLow, FLOOR_GLOSS.cloudHigh, cloud).mul(FLOOR_GLOSS.range)).mul(float(1).sub(j))
  const fresnel = min(float(FLOOR_FRESNEL_CAP), float(0.04).add(pow(float(1).sub(up), 5).mul(0.96))).mul(float(1).sub(smoothstep(FLOOR_LAMP_FADE.from, FLOOR_LAMP_FADE.to, up)))
  const lampGlow = vec3(1, 0.96, 0.88).mul(uLamp.z.mul(lampMap.y).mul(fresnel).mul(gloss).mul(inside).mul(edge.x).mul(edge.y))

  // The building's shell (floorProbe.ts): mirror the view ray, find where it leaves the building's box, and
  // read the cube map in the direction of that point from where the map was drawn.
  const uToFloor = uniform(new Matrix4())
  const uFromFloor = uniform(new Matrix3())
  const uHalf = uniform(new Vector3(1, 1, 1))
  const uCentre = uniform(new Vector3())
  const uShell = uniform(0)
  const from = uToFloor.mul(vec4(positionWorld, 1)).xyz
  const along = uToFloor.mul(vec4(incident.x, incident.y.negate(), incident.z, 0)).xyz
  // the distance to the box's face on each axis, the nearest of which is where the ray leaves
  const reach = uHalf.sub(from.mul(sign(along))).div(max(abs(along), vec3(1e-5, 1e-5, 1e-5)))
  const leaves = min(reach.x, min(reach.y, reach.z))
  const toward = uFromFloor.mul(from.add(along.mul(leaves)).sub(uCentre))
  const blur = float(FLOOR_PROBE.blurBase).add(log2(float(1).add(leaves.mul(FLOOR_PROBE.blurPerMetre))))
  const shell = cubeTexture(floorProbeBlank(), toward).level(blur)
  const shellFresnel = min(float(FLOOR_FRESNEL_CAP), float(0.04).add(pow(float(1).sub(max(along.y, float(0))), 5).mul(0.96)))
  mat.emissiveNode = lampGlow.add(shell.xyz.mul(shellFresnel).mul(gloss).mul(uShell).mul(FLOOR_PROBE.gain))
  const probeSlot: FloorProbeSlot = {
    set(map, toFloor, half, centre) {
      shell.value = map
      uToFloor.value.copy(toFloor)
      uFromFloor.value.setFromMatrix4(toFloor).transpose()
      uHalf.value.copy(half)
      uCentre.value.copy(centre)
      uShell.value = 1
    },
  }
  mat.userData.floorProbe = probeSlot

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
