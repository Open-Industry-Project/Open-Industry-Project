// Rail snapping for findSnap (snapFeatures.ts): a device (a sensor, a diverter, any mount) seated on a
// conveyor's guards or a declared surface.

import { SNAP_CONVEYOR_VISIBLE_THRESHOLD, SNAP_FACING_PRESERVED_DOT } from '../types'
import type { PartInstance } from '../types'
import { rustRailPickContact, rustSeatOnRail } from '../geometry/partGeometryLayout'
import type { SnapMount, SnapSurface } from '../parts/partApi'
import { bedView, isTailOriginConveyor, mountYOffset, partFootprint, rectangleBedOf, resolveInclineRad, toLocalXZ } from '../parts/partGeometry'
import { beltHorizontalExtent, beltXToS, buildBeltPath, sampleBeltPath } from '../conveyor/beltPath'
import { numParamOf, posedClone, snapOf } from './snapShared'
import type { SnapCandidate, SnapPose } from './snapFeatures'

// --- devices (sensors / diverter / any mount) onto rails: a conveyor's guards, a declared surface ---

/** A mount's declaration in the working shape {@link seatOnRail} reads (defaults applied). */
interface DeviceMount {
  /** device-local point that sits on the guard contact */
  localPos: { x: number; y: number; z: number }
  /** device local +Z faces inward (toward belt, sensors) vs outward (away, diverter) */
  faceInward: boolean
  /** Y offset: origin drops by this below the contact (sensor lift is negative) */
  yOffset: number
  /** push out from the guard along its outward normal */
  outwardOffset: number
  /** sensor: fit the range param so the beam spans the belt and reaches the far guard */
  autoFitRange: boolean
  /** which `number` param the auto-fit range writes (the mount's `fitRangeParam`; set whenever autoFitRange is) */
  fitRangeParam?: string
  /** the surface kind this device mounts on (the mount's `accepts`; a built-in device = `'conveyorGuard'`) */
  accepts: string
  /** committing the mount also soft-parents the device under its host (the mount's `attach`) */
  attach: boolean
}

/** Read one declared mount into the engine's working shape. The caller picks which mount (evalAgainst tries
 *  them all); this is a translation of the declaration, with the drop read off the device (`yOffsetParam`) - `at` is the local contact point, `face` whether
 *  local +Z aims at the host, `accepts` the surface kind it seeks (matched in railSocketsOf). */
function deviceMount(m: SnapMount, moving: PartInstance): DeviceMount {
  return {
    localPos: { x: m.at[0], y: m.at[1], z: m.at[2] },
    faceInward: m.face !== 'out',
    yOffset: mountYOffset(m, moving),
    outwardOffset: m.outwardOffset ?? 0,
    autoFitRange: typeof m.fitRangeParam === 'string',
    fitRangeParam: m.fitRangeParam,
    accepts: m.accepts,
    attach: m.attach === true,
  }
}

/** the running surface's height above a host's origin at a plan local X (a device seats on its guard there) */
type SurfaceYAt = (localX: number) => number

/**
 * A straight conveyor a device can mount onto: its bed's plan length + width, and, where the bed does not lie
 * flat, the surface height along it, so a device seats at the guard's local elevation. A belt reads that off its
 * path (tilted segments); an inclined straight (tiltDeg) is one plane pivoted about its centre, so its guard
 * runs (L/2)·cos out in plan and climbs x·tan along it (docs/conveyor-incline.md). Covers the built-in
 * roller/belt and a belt-like or straight custom/SDK conveyor, so an SDK sensor mounts on any of them (and a
 * device mounts on an SDK conveyor). Returns null for a non-conveyor target - the `'conveyorGuard'` surface a
 * mount accepts. */
function straightGuardHost(target: PartInstance): { bedLen: number; width: number; surfaceYAt: SurfaceYAt | null; frame?: [number, number] } | null {
  const bl = bedView(target, 'path')
  if (bl) {
    const path = buildBeltPath(bl.segments, bl.height)
    // A belt's frame runs past its bed by the end drums, and an eye at the discharge end stands there, on the
    // frame: where the belt hands over to the next conveyor. So the rail runs the frame's length, not the bed's.
    const fp = partFootprint(target)
    const frame: [number, number] = [(fp.cx ?? 0) - fp.hx, (fp.cx ?? 0) + fp.hx]
    return { bedLen: Math.max(beltHorizontalExtent(bl.segments), 1e-3), width: bl.width, surfaceYAt: (x) => sampleBeltPath(path, beltXToS(path, x)).y, frame }
  }
  const sv = rectangleBedOf(target)
  if (sv) {
    const th = resolveInclineRad(target)
    if (th === 0) return { bedLen: sv.length, width: sv.width, surfaceYAt: null }
    const tan = Math.tan(th)
    return { bedLen: sv.length * Math.cos(th), width: sv.width, surfaceYAt: (x) => x * tan }
  }
  return null
}

/**
 * One rail a device seats on, resolved in world space for a given approach: its plan segment a..b, the outward
 * side (unit, away from the host), and its world height at a contact on it.
 */
interface RailSeat {
  a: { x: number; z: number }
  b: { x: number; z: number }
  outward: { x: number; z: number }
  contact: { x: number; z: number }
  yAt: (contact: { x: number; z: number }) => number
}

/**
 * A rail socket on a host: `seat` picks the rail an approach at (px, pz) seats on. Every socket is a pair (a
 * conveyor's guards, a declared surface): two rails, and an approach takes the nearer side. `span` is the pair's
 * width, which a mount's `fitRangeParam` spans.
 */
interface RailSocket {
  label: string
  seat: (px: number, pz: number) => RailSeat
  span: number
}

/**
 * Every rail socket of a kind a target offers, for a mount that `accepts` it:
 *
 * - `'conveyorGuard'` on a conveyor: its guard pair, inferred from the bed (straightGuardHost) in that bed's own
 *   origin convention (isTailOriginConveyor): belt-like runs x 0..length from
 *   its tail, other straights are centre-origin. Assuming the tail form would shift the mountable band half a
 *   bed forward on every centre-origin host.
 * - each declared surface of that kind (definePart({ snap: { surfaces } })): a pair at z = ±width/2, centre-
 *   origin (x −L/2..+L/2, matching a custom part's centred footprint), flat, at the origin's height.
 *
 * Empty when the target offers nothing of that kind, which makes `accepts` a live dispatch key: a device seeking
 * an unknown kind snaps to nothing, even over a conveyor.
 */
export function railSocketsOf(target: PartInstance, kind: string): RailSocket[] {
  const out: RailSocket[] = []
  if (kind === 'conveyorGuard') {
    const conv = straightGuardHost(target)
    if (conv) {
      const tail = isTailOriginConveyor(target)
      const x0 = tail ? 0 : -conv.bedLen / 2
      const x1 = tail ? conv.bedLen : conv.bedLen / 2
      out.push(railPair(target, 'conveyorGuard', Math.min(x0, conv.frame?.[0] ?? x0), Math.max(x1, conv.frame?.[1] ?? x1), conv.width, conv.surfaceYAt))
    }
  }
  const snap = snapOf(target)
  snap?.surfaces?.forEach((surface: SnapSurface, i) => {
    if (surface.kind !== kind) return
    const len = numParamOf(target, surface.lengthParam)
    const width = numParamOf(target, surface.widthParam)
    if (len !== null && width !== null && len > 0 && width > 0) out.push(railPair(target, `surfaces[${i}]`, -len / 2, len / 2, width, null))
  })
  return out
}

/** the two side rails of a host bed, local x0..x1 at z = ±width/2; an approach takes the nearer side, judged at
 *  the rails' midpoints (their x is shared, so this compares lateral distance only) */
function railPair(target: PartInstance, label: string, x0: number, x1: number, width: number, surfaceYAt: SurfaceYAt | null): RailSocket {
  const ty = target.position[1]
  return {
    label,
    span: width,
    seat: (px, pz) => {
      const picked = rustRailPickContact(px, pz, target.position[0], target.position[2], target.rotationY, x0, x1, width)
      return {
        ...picked,
        yAt: (c) => ty + (surfaceYAt ? surfaceYAt(toLocalXZ(target, c.x, c.z).x) : 0),
      }
    },
  }
}

/**
 * The point-to-segment mount: a device places its declared local mount point on a host rail.
 */
export function seatOnRail(moving: PartInstance, proposed: SnapPose, target: PartInstance, spec: SnapMount, socket: RailSocket): SnapCandidate | null {
  const mount = deviceMount(spec, moving)
  const [px, py, pz] = proposed.position
  const rail = socket.seat(px, pz)
  const contact = rail.contact
  const guardY = rail.yAt(contact)
  const hit = rustSeatOnRail({
    px, py, pz, pyaw: proposed.rotationY,
    mFp: partFootprint(posedClone(moving, proposed)),
    atX: mount.localPos.x, atY: mount.localPos.y, atZ: mount.localPos.z,
    yOffset: mount.yOffset, outwardOffset: mount.outwardOffset,
    faceInward: mount.faceInward,
    cx: contact.x, guardY, cz: contact.z,
    outX: rail.outward.x, outZ: rail.outward.z,
    tx: target.position[0], tz: target.position[2], tyaw: target.rotationY,
    tFp: partFootprint(target),
    visibleThreshold: SNAP_CONVEYOR_VISIBLE_THRESHOLD,
    facingDot: SNAP_FACING_PRESERVED_DOT,
  })
  if (!hit) return null
  const fitParam = mount.autoFitRange ? mount.fitRangeParam : undefined
  return {
    pose: { position: [hit.x, hit.y, hit.z], rotationY: hit.yaw },
    targetId: target.id,
    cost: hit.cost,
    junction: { x: hit.jx, y: hit.jy, z: hit.jz },
    override: hit.override,
    ...(fitParam !== undefined ? { paramOverrides: { [fitParam]: socket.span + 2 * mount.outwardOffset } } : {}),
    ...(mount.attach ? { attach: true } : {}),
  }
}
