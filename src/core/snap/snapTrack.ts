// Track snapping for findSnap (snapFeatures.ts): chain transfers, blade stops and custom track parts seated on a
// roller conveyor's tracks.

import { FRAME_WALL_THICKNESS, SNAP_HEIGHT_COST_WEIGHT, SNAP_VISIBLE_THRESHOLD } from '../types'
import type { PartInstance } from '../types'
import { rustSnapTrack } from '../geometry/partGeometryLayout'
import type { SnapTrack } from '../parts/partApi'
import { isWorldPhaseRollerBed, rectangleBedOf, resolveInclineRad } from '../parts/partGeometry'
import { rollerBedPitch, rollerStations } from '../conveyor/rollerGrid'
import type { RollerGrid } from '../conveyor/rollerGrid'
import { clampToParamSpec, numParamOf, paramRange } from './snapShared'
import type { SnapCandidate, SnapPose } from './snapFeatures'

const TRACK_ENGAGE_DISTANCE = 2.0
const TRACK_HEIGHT_TOLERANCE = 2.0

export function snapTrack(
  moving: PartInstance,
  proposed: SnapPose,
  target: PartInstance,
  track: SnapTrack,
  grid?: RollerGrid,
): SnapCandidate | null {
  const hostView = isWorldPhaseRollerBed(target) ? rectangleBedOf(target) : null
  if (!hostView || resolveInclineRad(target) !== 0) return null
  const pitch = rollerBedPitch(target)
  if (pitch === null || pitch <= 0) return null
  const stations = rollerStations(target, grid)
  if (stations.length < 2) return null

  const lanes = track.lanes
  const authoredSpacing = lanes?.pitchParam !== undefined ? (numParamOf(moving, lanes.pitchParam) ?? -1) : -1
  const range = lanes?.pitchParam !== undefined ? paramRange(moving, lanes.pitchParam) : { lo: -Infinity, hi: Infinity }
  const hit = rustSnapTrack({
    px: proposed.position[0], py: proposed.position[1], pz: proposed.position[2], pyaw: proposed.rotationY,
    tx: target.position[0], tyBase: target.position[1], tz: target.position[2], tyaw: target.rotationY,
    hostLen: hostView.length, hostWid: hostView.width,
    targetLocalY: track.targetLocalY ?? 0,
    pitch,
    isLanes: !!lanes,
    chains: lanes ? (numParamOf(moving, lanes.countParam) ?? 1) : 1,
    authoredSpacing,
    paramLo: range.lo,
    paramHi: range.hi,
    engageDist: TRACK_ENGAGE_DISTANCE,
    heightTol: TRACK_HEIGHT_TOLERANCE,
    visibleThreshold: SNAP_VISIBLE_THRESHOLD,
    heightWeight: SNAP_HEIGHT_COST_WEIGHT,
    stations,
  })
  if (!hit) return null

  let paramOverrides: Record<string, number | boolean | string> | undefined
  if (lanes) {
    const overrides: Record<string, number | boolean | string> = {}
    if (lanes.pitchParam) overrides[lanes.pitchParam] = hit.spacing
    if (track.fitWidthParam) {
      overrides[track.fitWidthParam] = clampToParamSpec(moving, track.fitWidthParam, hostView.width * (track.fitWidthScale ?? 1))
    }
    if (Object.keys(overrides).length > 0) paramOverrides = overrides
  } else if (track.fitWidthParam) {
    const usableWidth = hostView.width - 2 * FRAME_WALL_THICKNESS - 0.01
    paramOverrides = { [track.fitWidthParam]: clampToParamSpec(moving, track.fitWidthParam, usableWidth * (track.fitWidthScale ?? 1)) }
  }

  return {
    pose: { position: [hit.x, hit.y, hit.z], rotationY: hit.yaw },
    targetId: target.id,
    cost: hit.cost,
    junction: { x: hit.jx, y: hit.jy, z: hit.jz },
    ...(paramOverrides ? { paramOverrides } : {}),
  }
}
