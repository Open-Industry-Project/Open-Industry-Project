// Thin adapter over Rust conveyor floor-support placement in engine/scene-mesh/src/hardware.rs.
import { rustLegPieces, rustLegStations } from './sceneMeshKernel'

const LEG_FRAME_WALL = 0.01
const LEG_BRACKET_RISE = 0.127
const LEG_KNEE_MAX = 0.6
const LEG_BOLT_DEPTH = 0.007

export const LEG_TAIL_OFFSET = 0.15
export const LEG_SPACING = 3.05
export const LEG_CLEARANCE = 1.0
export const LEG_MIN_HEIGHT = 0.05
export const LEG_STATION_CAPACITY = 8

export interface LegPiece {
  rz?: number
  px: number
  py: number
  pz: number
  sx: number
  sy: number
  sz: number
  up?: boolean
  side?: number
}

export function legPieces(width: number, height: number, dir = 0, frameDepth?: number, room = LEG_KNEE_MAX, slope = 0): { boxes: LegPiece[]; bolts: LegPiece[] } {
  return rustLegPieces(width, height, dir, frameDepth, room, slope)
}

export const LEG_REACH_X = LEG_KNEE_MAX + 0.03
export const LEG_REACH_OVER_HW = LEG_FRAME_WALL + 0.016 + 0.006 + 0.016 + 0.0195 + LEG_BOLT_DEPTH
export const LEG_TOP_RISE = LEG_BRACKET_RISE

export function legStations(span: number, center = 0): number[] {
  return rustLegStations(span, center)
}
