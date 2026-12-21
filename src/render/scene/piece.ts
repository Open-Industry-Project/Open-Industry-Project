import type { Vec3 } from '../../core/rig/rigPose'
import type { MeshPart, MeshLamp } from '../../core/parts/partApi'
import type { RigLabelShape } from '../../core/parts/partPackage'
import type { Font } from './labels'
import type { DrivenNode } from './nodeMotion'
import type { Mesh } from './mesh'
import type { Surface } from './surface'

/** One reusable shape in the frame of a part, rig link or articulated array instance. */
export interface Piece {
  mesh: Mesh
  local: number[]
  surface: Surface
  link?: string
  instance?: { index: number; rest: Vec3 }
  label?: { shape: RigLabelShape; font?: Font }
  lamps?: readonly (Omit<MeshLamp, 'name'> & { name?: string; param?: string })[]
  /** A reported drive value. Unnamed surfaces follow the physical deck. */
  drive?: string
  /** Per-instance belt UV scale and start in metres, then optional width scale and start. */
  fabric?: readonly number[]
  scroll?: MeshPart['scroll']
  spin?: MeshPart['spin']
  /** Inverse radians per metre, applied to the material of a roller bank. */
  grain?: number
  motion?: { node: DrivenNode; placement: number[] }
  squash?: { amount: number; lamp?: string; anchor: number }
  name?: string
  volume?: 'solid' | 'interact'
}

/** The stable semantic identity of a draw, used by picking, highlighting and camera feeds. */
export interface Target {
  partId?: string
  link?: string
  frameId?: number
  node?: string
  overlay?: boolean
  building?: boolean
  ignorePick?: boolean
  volume?: 'solid' | 'interact' | 'deck' | 'cargo'
}
