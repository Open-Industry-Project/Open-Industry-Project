// Stretch film on a unitised load: which bodies make up the load standing on a pallet, and the box the film
// draws around them. One pure function, shared by the sim (a wrapper's ctx.wrap, and a pallet authored as
// already wrapped when the run starts) and the idle cargo frame (the same authored pallet before Run), so the
// film a load shows stopped is the film it keeps once physics owns it.
//
// The film is an open-ended box in the anchor's frame (the pallet the load stands on). It rides that body: the
// renderer places it off the anchor's pose every frame, so a wrapped load carries its film down a lane, onto a
// truck's forks and into a rack.

import { geometry, vecAt } from './cargoGeometry'
import type { Quat, Vec3 } from './rig/rigPose'

/** one cargo body as the wrap sees it: world centre, orientation, half extents */
export interface WrapBody {
  pos: Vec3
  quat: Quat
  half: Vec3
}

/** Read the simulation snapshot without building temporary poses for the candidate rows. */
interface PackedWrapBodies {
  length: number
  poses: Float32Array
  boxes: readonly { hx: number; hy: number; hz: number }[]
  candidates?: readonly number[] | null
}

/** the film box in the anchor's local frame */
export interface FilmBox {
  min: Vec3
  max: Vec3
}

/** A pallet on its side needs the full scan. */
export function wrapReach(a: WrapBody, dy: number): number | null {
  const d = geometry.data(6)
  d.set(a.quat)
  d[4] = a.half[0]
  d[5] = a.half[2]
  const radius = geometry.wasm.wrap_reach(dy)
  return radius < 0 ? null : radius
}

type Bodies = readonly WrapBody[] | PackedWrapBodies

function writeBody(d: Float64Array, at: number, bodies: Bodies, i: number): boolean {
  if ('poses' in bodies) {
    const b = bodies.boxes[i]
    if (!b) return false
    for (let k = 0; k < 7; k++) d[at + k] = bodies.poses[i * 7 + k]!
    d[at + 7] = b.hx
    d[at + 8] = b.hy
    d[at + 9] = b.hz
  } else {
    const b = bodies[i]
    if (!b) return false
    d.set(b.pos, at)
    d.set(b.quat, at + 3)
    d.set(b.half, at + 7)
  }
  return true
}

function fit(anchor: number, bodies: Bodies, pallet: boolean, members?: readonly number[]) {
  const rows = members ?? ('poses' in bodies ? bodies.candidates : null)
  const count = rows?.length ?? bodies.length
  const d = geometry.data(10 + count * 11)
  if (!writeBody(d, 0, bodies, anchor)) return null
  let at = 10
  for (let k = 0; k < count; k++) {
    const i = rows ? rows[k]! : k
    if (i === anchor || !writeBody(d, at, bodies, i)) continue
    d[at + 10] = i
    at += 11
  }
  geometry.data(at)
  const n = geometry.wasm.wrap(pallet, !!members)
  if (!members && !n) return null
  const out = geometry.data(at)
  return { members: Array.from(out.subarray(6, 6 + n)), box: { min: vecAt(out), max: vecAt(out, 3) } }
}

/** Fit the film to the bodies supported by the anchor. A gap separates the next rack level. */
export function wrapLoad(anchor: number, bodies: Bodies, anchorIsPallet: boolean): { members: number[]; box: FilmBox } | null {
  return fit(anchor, bodies, anchorIsPallet)
}

/** Fit exactly the members of an authored load, including a bare anchor. */
export function fitLoad(anchor: number, members: readonly number[], bodies: readonly WrapBody[], anchorIsPallet: boolean): FilmBox {
  return fit(anchor, bodies, anchorIsPallet, members)!.box
}

/** The lowest pallet, otherwise the lowest body. Empty lists return -1. */
export function wrapAnchor(candidates: readonly { index: number; y: number; pallet: boolean }[]): number {
  const d = geometry.data(candidates.length * 3)
  let at = 0
  for (const c of candidates) {
    d[at++] = c.index
    d[at++] = c.y
    d[at++] = +c.pallet
  }
  return geometry.wasm.wrap_anchor()
}

/** Tangent corner trailing the roll in the anchor's x/z plane. */
export function webCorner(box: FilmBox, roll: readonly [number, number], travel: readonly [number, number]): [number, number] {
  const d = geometry.data(10)
  d.set(box.min)
  d.set(box.max, 3)
  d.set(roll, 6)
  d.set(travel, 8)
  geometry.wasm.web_corner()
  return [d[0]!, d[1]!]
}
