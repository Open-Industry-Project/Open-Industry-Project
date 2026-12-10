// Lamp state shared by a rig's own links (rig.ts) and its geometry() submeshes (rigProcedural.ts): the material
// entry a lamp is painted through, the paint itself, and the ease a lamp-driven squash runs at.

import { Color, Material, MeshStandardMaterial } from 'three'
import type { RigLamp } from '../../../core/parts/partPackage'
import { LampBank } from '../lampBank'

export const LAMP_OFF_COLOR = 0x2a2d31 // dark neutral an unlit lamp link shows when its lamp authors no `offColor`
export const SQUASH_TAU = 0.05 // time constant (s) of the squash ease - a cup settles ~95% in ~0.15 s

// C-emissive lamp-link material entry (see buildRig's lampMats)
// `bank`: a lamp drawn as an instance of a LampBank - painted through the bank's per-instance data, never `mat`
export type LampMat = { name: string; mat: MeshStandardMaterial; color: Color; off: Color; opacity?: number; bank?: { bank: LampBank; index: number } }

// C-emissive: light/darken one lamp link's material (mirrors the built-in stack-light paintLens - lit =
// tint + emissive at full energy, a lamp `opacity` lens going translucent over its core; off = the unlit
// albedo, opaque).
export function paintLamp(lm: LampMat, on: boolean): void {
  if (lm.bank) {
    lm.bank.bank.paint(lm.bank.index, on)
    return
  }
  if (on) {
    lm.mat.color.copy(lm.color)
    lm.mat.emissive.copy(lm.color)
    lm.mat.emissiveIntensity = 1
    if (lm.opacity !== undefined) {
      lm.mat.transparent = true
      lm.mat.opacity = lm.opacity
    }
  } else {
    lm.mat.color.copy(lm.off)
    lm.mat.emissive.setHex(0x000000)
    lm.mat.emissiveIntensity = 0
    if (lm.opacity !== undefined) {
      lm.mat.transparent = false
      lm.mat.opacity = 1
    }
  }
}

/**
 * A mesh lamp on a model material its link does not remap. The model's material is shared by every part that uses
 * the model, so the lamp lights a material of the part's own, filled from the model's once the model loads. Its dark
 * colour is the model material's colour then, unless the lamp gives an `offColor`.
 */
export function ownedMeshLamp(lamp: Pick<RigLamp, 'emissive' | 'offColor' | 'opacity'>, name: string): { lm: LampMat; adopt: (source: Material) => void } {
  // emissiveIntensity 0 is the dark state paintLamp leaves, so a load before the first paint reads as dark
  const mat = new MeshStandardMaterial({ color: LAMP_OFF_COLOR, emissiveIntensity: 0 })
  const off = lamp.offColor ? new Color(lamp.offColor[0], lamp.offColor[1], lamp.offColor[2]) : new Color(LAMP_OFF_COLOR)
  mat.color.copy(off)
  const lm: LampMat = { name, mat, color: new Color(lamp.emissive[0], lamp.emissive[1], lamp.emissive[2]), off, ...(lamp.opacity !== undefined ? { opacity: lamp.opacity } : {}) }
  let adopted = false
  const adopt = (source: Material): void => {
    if (adopted) return
    adopted = true
    const lit = mat.emissiveIntensity > 0
    const from = source as MeshStandardMaterial
    if (from.isMeshStandardMaterial) mat.copy(from)
    else {
      // an unlit or other model material: its base settings, colour and texture
      Material.prototype.copy.call(mat, source)
      if (from.color?.isColor) mat.color.copy(from.color)
      mat.map = from.map ?? null
    }
    mat.emissiveMap = null // the lamp lights the whole material evenly
    if (!lamp.offColor) off.copy(mat.color)
    mat.needsUpdate = true
    paintLamp(lm, lit)
  }
  return { lm, adopt }
}
