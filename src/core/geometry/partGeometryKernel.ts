import { portableMath } from '../motionTrig'
import { coreWasmModule } from '../wasmStore'
import type { BeltSegmentSpec, BuildingPart, BuildingWallRule } from '../types'

export interface WasmPartGeometry {
  memory: { buffer: ArrayBuffer }
  pg_input(n: number): number
  pg_output(): number
  pg_snap(ends: number, mode: number): number
  pg_neighbors(n: number, discs: number, xz: number, y: number): number
  pg_sink_links(n: number): number
  pg_column_hits(n: number, yaw: number, half: number): number
  pg_building_half(x: number, z: number, yaw: number, length: number, width: number, base: number): number
  pg_column_lines(sections: number, spacing: number): number
  pg_wall_rule(start: number, run: number, gap: number, count: number, cell: number, perimeter: number): number
  pg_building_boxes(count: number): number
  pg_spur_hits(n: number, xz: number, y: number): number
  pg_lane_hits(n: number, xz: number, y: number, stands: number): number
  pg_fillet_corner(radius: number, turn: number, inLen: number, outLen: number): number
  pg_belt_segment_angles(segCount: number): number
  pg_belt_segment_frames(segCount: number): number
  pg_build_belt_path(segCount: number, height: number): number
  pg_sample_belt_path(sIn: number, ext: number): number
  pg_belt_x_to_s(xLocal: number, ext: number): number
  pg_belt_colliders(minLength: number): number
  pg_belt_guard_chords(openingsXCount: number, openingsSCount: number, extendEnds: number, bendSubdiv: number): number
  pg_merge_collinear_chords(chordCount: number): number
  pg_sweep_frames(rowCount: number): number
  pg_sweep_pose_at(frameCount: number, s: number): number
  pg_sweep_candidates_at(frameCount: number, width: number, lx: number, lz: number): number
  pg_sweep_stations(frameCount: number, segRad: number): number
  pg_merge_guard_runs(wallCount: number): number
  pg_sdk_curved_deck_subs(innerRadius: number, width: number, sweepDeg: number, speed: number, rotationY: number, stub: number): number
  pg_sweep_deck_subs(frameCount: number, width: number, speed: number, worldX: number, worldZ: number, rotationY: number, thickness: number, maxSegmentDeg: number): number
  pg_kept_segments(x0: number, x1: number, openingCount: number): number
  pg_mitre_coefficient(ax: number, az: number, bx: number, bz: number): number
  pg_guard_junctions(tolerance: number, contactHeight: number): number
  pg_belt_guard_walls(): number
  pg_curved_guard_walls(): number
  pg_swept_guard_walls(): number
  pg_flex_polyline(pointCount: number): number
  pg_flex_stations(pointCount: number, n: number): number
  pg_straight_guard_holes(): number
  pg_curved_guard_holes(): number
  pg_flush_on_edges(nEdges: number, nFaces: number): number
  pg_surface_rest_pose(): number
  pg_surface_align_pose(alignAxis: number): number
  pg_body_overlaps_xz(): number
  pg_snap_chain(): number
  pg_snap_edge_mount(): number
  pg_snap_edge_mount_into(): number
  pg_snap_face_mount(): number
  pg_rail_pick_contact(): number
  pg_seat_on_rail(): number
  pg_snap_track(): number
  pg_roller_stations(): number
  pg_resolve_roller_grids(nodeCount: number): number
  pg_structure_connections(platformCount: number, guestCount: number): number
  pg_cut_post_deltas(deltaCount: number, axis: number): number
  pg_deck_strip_rects(hl: number, hw: number): number
  pg_straight_guard_openings(length: number): number
  pg_pallet_pieces(length: number, width: number, height: number): number
  pg_pallet_collider(length: number, width: number, height: number): number
  pg_pallet_fork_entry(length: number, width: number, height: number, spread: number, bladeWidth: number, bladeThickness: number): number
  pg_fitting_spreads(length: number, width: number, shortFace: number, bladeWidth: number, bladeThickness: number): number
  pg_clip_box(): number
  pg_lane_solids(deckCount: number, solidCount: number, portCount: number, hasLoad: number, loadWidth: number, loadHeight: number): number
  pg_leg_rests(deckCount: number, leggedCount: number, floorY: number): number
  pg_hull_hits_box(hx: number, hz: number): number
}

declare const WebAssembly: {
  Instance: new (
    module: object,
    imports: { motion: Pick<typeof Math, 'sin' | 'cos' | 'tan' | 'atan2'> },
  ) => { exports: WasmPartGeometry }
}

let cached: WasmPartGeometry | undefined
export function partGeometryWasm(): WasmPartGeometry {
  if (cached) return cached
  return (cached = new WebAssembly.Instance(coreWasmModule('part-geometry'), { motion: portableMath }).exports)
}
const wasm = partGeometryWasm

interface Bounds { x0: number; x1: number; z0: number; z1: number; y0: number; y1: number }
interface Disc { x: number; z: number; r: number }

function* neighbors<T>(queries: readonly T[], targets: readonly T[], xz: number, y: number, width: 3 | 6,
  pack: (arr: Float64Array, i: number, row: T) => void): Generator<[T, T[]]> {
  if (!queries.length) return
  if (!targets.length) {
    for (const q of queries) yield [q, []]
    return
  }
  // Limit the pair buffer even when every footprint overlaps every other.
  const batch = Math.max(1, Math.floor(500_000 / targets.length))
  const w = wasm()
  for (let base = 0; base < queries.length; base += batch) {
    const n = Math.min(batch, queries.length - base)
    const len = (n + targets.length) * width
    const ptr = w.pg_input(len)
    const view = new Float64Array(w.memory.buffer, ptr, len)
    for (let i = 0; i < n; i++) pack(view, i * width, queries[base + i]!)
    for (let j = 0; j < targets.length; j++) pack(view, (n + j) * width, targets[j]!)
    const count = w.pg_neighbors(n, Number(width === 3), xz, y)
    // The caller can run more geometry queries between yields.
    const pairs = new Float64Array(w.memory.buffer, w.pg_output(), count).slice()
    let k = 0
    for (let i = 0; i < n; i++) {
      const q = queries[base + i]!
      const hits: T[] = []
      while (pairs[k] === i) {
        const other = targets[pairs[k + 1]!]!
        if (other !== q) hits.push(other)
        k += 2
      }
      yield [q, hits]
    }
  }
}

function writeBox(arr: Float64Array, i: number, b: Bounds): void {
  arr[i] = b.x0
  arr[i + 1] = b.x1
  arr[i + 2] = b.z0
  arr[i + 3] = b.z1
  arr[i + 4] = b.y0
  arr[i + 5] = b.y1
}

export function rustNearbyBoxes<T extends Bounds>(queries: readonly T[], targets: readonly T[], xz: number, y: number) {
  return neighbors<T>(queries, targets, xz, y, 6, writeBox)
}

export function rustNearbyDiscs<T extends Disc>(queries: readonly T[], targets: readonly T[], margin: number) {
  return neighbors(queries, targets, margin, 0, 3, (arr, i, b) => {
    arr[i] = b.x
    arr[i + 1] = b.z
    arr[i + 2] = b.r
  })
}

export function rustSinkLinks<T extends { lane: Bounds; body: Bounds }>(sinks: readonly Bounds[][], parts: readonly T[]): T[][] {
  if (!sinks.length) return []
  if (!parts.length) return sinks.map(() => [])
  const w = wasm()
  const len = sinks.reduce((n, zones) => n + 1 + zones.length * 6, parts.length * 12)
  const ptr = w.pg_input(len)
  const view = new Float64Array(w.memory.buffer, ptr, len)
  let i = 0
  for (const { lane, body } of parts) {
    writeBox(view, i, lane)
    writeBox(view, i + 6, body)
    i += 12
  }
  for (const zones of sinks) {
    view[i++] = zones.length
    for (const zone of zones) {
      writeBox(view, i, zone)
      i += 6
    }
  }
  const n = w.pg_sink_links(parts.length)
  const out = new Float64Array(w.memory.buffer, w.pg_output(), n)
  const result: T[][] = []
  for (let at = 0; at < n;) {
    const end = at + 1 + out[at]!
    result.push(Array.from(out.subarray(at + 1, end), j => parts[j]!))
    at = end
  }
  return result
}

export function rustBuildingHalf(part: BuildingPart, base: number): number {
  const { lengthSections, widthSections } = part.params
  return wasm().pg_building_half(part.position[0], part.position[2], part.rotationY, lengthSections, widthSections, base)
}

export function rustColumnLines(sections: number, spacing: number): number[] {
  const w = wasm()
  const len = w.pg_column_lines(sections, spacing)
  return Array.from(new Float64Array(w.memory.buffer, w.pg_output(), len))
}

export function rustWallRuleMatches(rule: BuildingWallRule, cell: number, perimeter: number): boolean {
  return !!wasm().pg_wall_rule(rule.start, rule.run, rule.gap, rule.count, cell, perimeter)
}

export interface YawBox {
  hx: number
  hy: number
  hz: number
  x: number
  y: number
  z: number
}

export function rustBuildingBoxes(part: BuildingPart): YawBox[] {
  const w = wasm()
  const { lengthSections, widthSections, heightSections, columnSpacing, rules = [], openDoors = [] } = part.params
  const len = 8 + 5 * rules.length + 2 * openDoors.length
  const ptr = w.pg_input(len)
  const input = new Float64Array(w.memory.buffer, ptr, len)
  input.set([...part.position, part.rotationY, lengthSections, widthSections, heightSections, columnSpacing ?? 0])
  let at = 8
  for (const rule of rules) {
    const count = rule.wall === 'dock_door' ? (rule.doorCount === 2 ? 2 : 1) : 0
    input.set([rule.start, rule.run, rule.gap, rule.count, count], at)
    at += 5
  }
  for (const key of openDoors) {
    const [cell, leaf] = key.split(':').map(Number)
    input[at++] = key === cell + ':' + leaf ? cell! : -1
    input[at++] = leaf!
  }
  const n = w.pg_building_boxes(rules.length)
  if (!n) throw Error('Invalid building geometry for ' + part.id)
  const rows = new Float64Array(w.memory.buffer, w.pg_output(), n)
  const boxes: YawBox[] = []
  for (let i = 0; i < n; i += 6) {
    boxes.push({ hx: rows[i]!, hy: rows[i + 1]!, hz: rows[i + 2]!, x: rows[i + 3]!, y: rows[i + 4]!, z: rows[i + 5]! })
  }
  return boxes
}

interface Placement { position: readonly number[]; rotationY: number }
interface Footprint { hx: number; hz: number; cx?: number; cz?: number }

export function rustColumnHits<T extends { part: Placement; fp: Footprint }>(
  columns: readonly { x: number; z: number }[], parts: readonly T[], yaw: number, half: number,
) {
  const w = wasm()
  const len = columns.length * 2 + parts.length * 7
  const ptr = w.pg_input(len)
  const view = new Float64Array(w.memory.buffer, ptr, len)
  let i = 0
  for (const c of columns) {
    view[i++] = c.x
    view[i++] = c.z
  }
  for (const { part, fp } of parts) {
    view.set([part.position[0]!, part.position[2]!, part.rotationY, fp.cx ?? 0, fp.cz ?? 0, fp.hx, fp.hz], i)
    i += 7
  }
  const n = w.pg_column_hits(columns.length, yaw, half)
  const out = new Float64Array(w.memory.buffer, w.pg_output(), n)
  const hits: { entry: T; hit: { x: number; z: number } }[] = []
  for (let j = 0; j < n; j += 2) hits.push({ entry: parts[out[j]!]!, hit: columns[out[j + 1]!]! })
  return hits
}

interface ClosedSide {
  index: number
  spur: Placement
  host: { hw: number; slope: number; sides: { left: readonly number[]; right: readonly number[] } }
}

export function rustSpurHits<T extends ClosedSide>(hosts: readonly T[], ends: readonly number[], xz: number, y: number) {
  const w = wasm()
  const len = hosts.length * 11 + ends.length
  const ptr = w.pg_input(len)
  const view = new Float64Array(w.memory.buffer, ptr, len)
  let i = 0
  for (const { index, spur, host } of hosts) {
    view.set([index, ...spur.position, spur.rotationY, host.hw, host.slope, ...host.sides.left, ...host.sides.right], i)
    i += 11
  }
  view.set(ends, i)
  const n = w.pg_spur_hits(hosts.length, xz, y)
  const out = new Float64Array(w.memory.buffer, w.pg_output(), n)
  const hits: { host: T; other: number }[] = []
  for (let j = 0; j < n; j += 2) hits.push({ host: hosts[out[j]!]!, other: out[j + 1]! })
  return hits
}

export function rustConveyorSnap(data: readonly number[], ends: number, mode: 'cost' | 'freeEnd' | 'turn') {
  const w = wasm()
  const ptr = w.pg_input(data.length)
  new Float64Array(w.memory.buffer, ptr, data.length).set(data)
  const len = w.pg_snap(ends, mode === 'cost' ? 0 : mode === 'freeEnd' ? 1 : 2)
  if (!len) return null
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  return {
    end: out[0]!, socket: out[1]!,
    pose: { position: [out[2]!, out[3]!, out[4]!] as [number, number, number], rotationY: out[5]! },
    cost: out[6]!, junction: { x: out[7]!, y: out[8]!, z: out[9]! },
  }
}

function writeSegments(w: WasmPartGeometry, segments: readonly BeltSegmentSpec[]): void {
  const ptr = w.pg_input(segments.length * 2)
  const view = new Float64Array(w.memory.buffer, ptr, segments.length * 2)
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!
    view[i * 2] = seg.length
    view[i * 2 + 1] = seg.tiltDeg
  }
}

export interface PackedBeltPath {
  height: number
  topLength: number
  loopLength: number
  bounds: { minX: number; maxX: number; minY: number; maxY: number }
  runs: { x: number; y: number; angle: number; effLength: number; sStart: number }[]
  joints: {
    cx: number
    cy: number
    tpx: number
    tpy: number
    turning: number
    radius: number
    inset: number
    arcLength: number
    sStart: number
    angleIn: number
  }[]
}

function packedPathLen(path: PackedBeltPath): number {
  return 9 + path.runs.length * 5 + path.joints.length * 10
}

function writePathInto(view: Float64Array, path: PackedBeltPath): number {
  view[0] = path.height
  view[1] = path.topLength
  view[2] = path.loopLength
  view[3] = path.bounds.minX
  view[4] = path.bounds.maxX
  view[5] = path.bounds.minY
  view[6] = path.bounds.maxY
  view[7] = path.runs.length
  view[8] = path.joints.length
  let off = 9
  for (const r of path.runs) {
    view[off] = r.x
    view[off + 1] = r.y
    view[off + 2] = r.angle
    view[off + 3] = r.effLength
    view[off + 4] = r.sStart
    off += 5
  }
  for (const j of path.joints) {
    view[off] = j.cx
    view[off + 1] = j.cy
    view[off + 2] = j.tpx
    view[off + 3] = j.tpy
    view[off + 4] = j.turning
    view[off + 5] = j.radius
    view[off + 6] = j.inset
    view[off + 7] = j.arcLength
    view[off + 8] = j.sStart
    view[off + 9] = j.angleIn
    off += 10
  }
  return off
}

function writePath(w: WasmPartGeometry, path: PackedBeltPath): void {
  const n = packedPathLen(path)
  const ptr = w.pg_input(n)
  writePathInto(new Float64Array(w.memory.buffer, ptr, n), path)
}

export function rustFilletCorner(radius: number, turn: number, inLen: number, outLen: number): { inset: number; radius: number } {
  const w = wasm()
  const len = w.pg_fillet_corner(radius, turn, inLen, outLen)
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  return { inset: out[0]!, radius: out[1]! }
}

export function rustBeltSegmentAngles(segments: readonly BeltSegmentSpec[]): { angles: number[]; turns: number[] } {
  const w = wasm()
  writeSegments(w, segments)
  const n = segments.length
  const len = w.pg_belt_segment_angles(n)
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  const angles: number[] = []
  const turns: number[] = []
  for (let i = 0; i < n; i++) angles.push(out[i]!)
  for (let i = 0; i < n; i++) turns.push(out[n + i]!)
  return { angles, turns }
}

export function rustBeltSegmentFrames(segments: readonly BeltSegmentSpec[]): {
  corners: { x: number; y: number }[]
  tangents: { x: number; y: number }[]
} {
  const w = wasm()
  writeSegments(w, segments)
  const n = segments.length
  const len = w.pg_belt_segment_frames(n)
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  const corners: { x: number; y: number }[] = []
  const tangents: { x: number; y: number }[] = []
  const cornerCount = n + 1
  for (let i = 0; i < cornerCount; i++) {
    corners.push({ x: out[i * 2]!, y: out[i * 2 + 1]! })
  }
  const base = cornerCount * 2
  for (let i = 0; i < n; i++) {
    tangents.push({ x: out[base + i * 2]!, y: out[base + i * 2 + 1]! })
  }
  return { corners, tangents }
}

export function rustBuildBeltPath(segments: readonly BeltSegmentSpec[], height: number): PackedBeltPath {
  const w = wasm()
  writeSegments(w, segments)
  const len = w.pg_build_belt_path(segments.length, height)
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  const runCount = out[7]!
  const jointCount = out[8]!
  let off = 9
  const runs: PackedBeltPath['runs'] = []
  for (let i = 0; i < runCount; i++) {
    runs.push({
      x: out[off]!,
      y: out[off + 1]!,
      angle: out[off + 2]!,
      effLength: out[off + 3]!,
      sStart: out[off + 4]!,
    })
    off += 5
  }
  const joints: PackedBeltPath['joints'] = []
  for (let i = 0; i < jointCount; i++) {
    joints.push({
      cx: out[off]!,
      cy: out[off + 1]!,
      tpx: out[off + 2]!,
      tpy: out[off + 3]!,
      turning: out[off + 4]!,
      radius: out[off + 5]!,
      inset: out[off + 6]!,
      arcLength: out[off + 7]!,
      sStart: out[off + 8]!,
      angleIn: out[off + 9]!,
    })
    off += 10
  }
  return {
    height: out[0]!,
    topLength: out[1]!,
    loopLength: out[2]!,
    bounds: { minX: out[3]!, maxX: out[4]!, minY: out[5]!, maxY: out[6]! },
    runs,
    joints,
  }
}

export function rustSampleBeltPath(path: PackedBeltPath, sIn: number, ext: boolean): { x: number; y: number; angle: number } {
  const w = wasm()
  writePath(w, path)
  const len = w.pg_sample_belt_path(sIn, ext ? 1 : 0)
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  return { x: out[0]!, y: out[1]!, angle: out[2]! }
}

export function rustBeltXToS(path: PackedBeltPath, xLocal: number, ext: boolean): number {
  const w = wasm()
  writePath(w, path)
  return w.pg_belt_x_to_s(xLocal, ext ? 1 : 0)
}

export type RustBeltCollider =
  | { kind: 'box'; cx: number; cy: number; angle: number; length: number; height: number; tanX: number; tanY: number }
  | { kind: 'hull'; points: { x: number; y: number }[]; tanX: number; tanY: number }

export function rustBeltColliders(path: PackedBeltPath, minLength: number): RustBeltCollider[] {
  const w = wasm()
  writePath(w, path)
  const len = w.pg_belt_colliders(minLength)
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  const colliders: RustBeltCollider[] = []
  let off = 0
  while (off < len) {
    if (out[off] === 0) {
      colliders.push({
        kind: 'box',
        cx: out[off + 1]!,
        cy: out[off + 2]!,
        angle: out[off + 3]!,
        length: out[off + 4]!,
        height: out[off + 5]!,
        tanX: out[off + 6]!,
        tanY: out[off + 7]!,
      })
      off += 8
    } else {
      colliders.push({
        kind: 'hull',
        points: [
          { x: out[off + 1]!, y: out[off + 2]! },
          { x: out[off + 3]!, y: out[off + 4]! },
          { x: out[off + 5]!, y: out[off + 6]! },
          { x: out[off + 7]!, y: out[off + 8]! },
        ],
        tanX: out[off + 9]!,
        tanY: out[off + 10]!,
      })
      off += 11
    }
  }
  return colliders
}

export function rustBeltGuardChords(
  path: PackedBeltPath,
  openingsX: readonly [number, number][],
  openingsS: readonly [number, number][],
  extendEnds: boolean,
  bendSubdiv: number,
): { midX: number; midY: number; len: number; angle: number }[] {
  const w = wasm()
  const total = packedPathLen(path) + openingsX.length * 2 + openingsS.length * 2
  const ptr = w.pg_input(total)
  const view = new Float64Array(w.memory.buffer, ptr, total)
  let off = writePathInto(view, path)
  for (const [a, b] of openingsX) {
    view[off] = a
    view[off + 1] = b
    off += 2
  }
  for (const [a, b] of openingsS) {
    view[off] = a
    view[off + 1] = b
    off += 2
  }
  const len = w.pg_belt_guard_chords(openingsX.length, openingsS.length, extendEnds ? 1 : 0, bendSubdiv)
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  const chords: { midX: number; midY: number; len: number; angle: number }[] = []
  for (let i = 0; i < len; i += 4) {
    chords.push({ midX: out[i]!, midY: out[i + 1]!, len: out[i + 2]!, angle: out[i + 3]! })
  }
  return chords
}

export function rustMergeCollinearChords(
  chords: readonly { midX: number; midY: number; len: number; angle: number }[],
): { midX: number; midY: number; len: number; angle: number }[] {
  if (chords.length < 2) return chords.map((c) => ({ ...c }))
  const w = wasm()
  const ptr = w.pg_input(chords.length * 4)
  const view = new Float64Array(w.memory.buffer, ptr, chords.length * 4)
  for (let i = 0; i < chords.length; i++) {
    const c = chords[i]!
    view[i * 4] = c.midX
    view[i * 4 + 1] = c.midY
    view[i * 4 + 2] = c.len
    view[i * 4 + 3] = c.angle
  }
  const len = w.pg_merge_collinear_chords(chords.length)
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  const merged: { midX: number; midY: number; len: number; angle: number }[] = []
  for (let i = 0; i < len; i += 4) {
    merged.push({ midX: out[i]!, midY: out[i + 1]!, len: out[i + 2]!, angle: out[i + 3]! })
  }
  return merged
}

// --- sweep path ---

export interface PackedSweepRow {
  length: number
  radius: number
  rise: number
}

export interface PackedSweepPose {
  x: number
  z: number
  y: number
  heading: number
  radius: number
  grade: number
}

export interface PackedSweepRowFrame {
  row: PackedSweepRow
  s0: number
  start: PackedSweepPose
  end: PackedSweepPose
  cx: number
  cz: number
  turn: number
  risePerRad: number
  grade: number
}

const SWEEP_FRAME_WORDS = 21

function writeSweepFrames(w: WasmPartGeometry, frames: readonly PackedSweepRowFrame[]): void {
  const n = frames.length * SWEEP_FRAME_WORDS
  const ptr = w.pg_input(n)
  writeSweepFramesInto(new Float64Array(w.memory.buffer, ptr, n), frames)
}

function writeSweepFramesInto(view: Float64Array, frames: readonly PackedSweepRowFrame[]): void {
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i]!
    const o = i * SWEEP_FRAME_WORDS
    view[o] = f.row.length
    view[o + 1] = f.row.radius
    view[o + 2] = f.row.rise
    view[o + 3] = f.s0
    view[o + 4] = f.start.x
    view[o + 5] = f.start.z
    view[o + 6] = f.start.y
    view[o + 7] = f.start.heading
    view[o + 8] = f.start.radius
    view[o + 9] = f.start.grade
    view[o + 10] = f.end.x
    view[o + 11] = f.end.z
    view[o + 12] = f.end.y
    view[o + 13] = f.end.heading
    view[o + 14] = f.end.radius
    view[o + 15] = f.end.grade
    view[o + 16] = f.cx
    view[o + 17] = f.cz
    view[o + 18] = f.turn
    view[o + 19] = f.risePerRad
    view[o + 20] = f.grade
  }
}

export type LaneSurface =
  | { kind: 'decks'; decks: readonly { box: { min: readonly number[]; max: readonly number[] } }[] }
  | { kind: 'straight'; width: number; length: number; incline: number }
  | { kind: 'belt'; width: number; extent: number; path: PackedBeltPath }
  | { kind: 'ring'; width: number; inner: number }
  | { kind: 'sweep'; width: number; frames: readonly PackedSweepRowFrame[] }

export interface LaneHost {
  index: number
  part: Placement
  bounds: Bounds
  footprint: Footprint | null
  surface: LaneSurface
  height: number
}

interface LaneObstacle {
  index: number
  part: Placement
  solids: readonly { pos: readonly number[]; he: readonly number[]; quat: readonly number[] }[]
}

export function rustLaneHits<H extends LaneHost, O extends LaneObstacle>(
  hosts: readonly H[], obstacles: readonly O[], xz: number, y: number, stands: number,
) {
  const hits: { host: H; obstacle: O; solid: number; deck: number; inset: number; top: number; gap: number; usesHeight: boolean }[] = []
  if (!hosts.length || !obstacles.length) return hits
  let n = 20 * hosts.length + 6 * obstacles.length
  for (const { surface: s } of hosts) {
    if (s.kind === 'decks') n += s.decks.length * 5
    if (s.kind === 'belt') n += packedPathLen(s.path)
    if (s.kind === 'sweep') n += s.frames.length * SWEEP_FRAME_WORDS
  }
  for (const ob of obstacles) n += ob.solids.length * 10
  const w = wasm()
  const ptr = w.pg_input(n)
  const data = new Float64Array(w.memory.buffer, ptr, n)
  let at = 0
  for (const { index, part, bounds, footprint: fp, surface: s, height } of hosts) {
    data.set([index, ...part.position, part.rotationY], at)
    writeBox(data, at + 5, bounds)
    const cx = fp?.cx ?? 0, cz = fp?.cz ?? 0, hx = fp?.hx ?? 0, hz = fp?.hz ?? 0
    data.set([height, cx - hx, cx + hx, cz - hz, cz + hz], at + 11)
    at += 20
    switch (s.kind) {
      case 'decks':
        data.set([0, 0, s.decks.length, 0], at - 4)
        for (const { box: { min, max } } of s.decks) {
          data.set([min[0]!, max[0]!, min[2]!, max[2]!, max[1]!], at)
          at += 5
        }
        break
      case 'straight':
        data.set([1, s.width, s.length, s.incline], at - 4)
        break
      case 'belt':
        data.set([2, s.width, s.extent, 0], at - 4)
        at += writePathInto(data.subarray(at), s.path)
        break
      case 'ring':
        data.set([3, s.width, s.inner, 0], at - 4)
        break
      case 'sweep':
        data.set([4, s.width, s.frames.length, 0], at - 4)
        writeSweepFramesInto(data.subarray(at), s.frames)
        at += SWEEP_FRAME_WORDS * s.frames.length
    }
  }
  for (const { index, part, solids } of obstacles) {
    data.set([index, ...part.position, part.rotationY, solids.length], at)
    at += 6
    for (const { pos, he, quat } of solids) {
      data.set([...pos, ...he, ...quat], at)
      at += 10
    }
  }
  const len = w.pg_lane_hits(hosts.length, xz, y, stands)
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  for (let i = 0; i < len; i += 8) hits.push({
    host: hosts[out[i]!]!, obstacle: obstacles[out[i + 1]!]!, solid: out[i + 2]!, deck: out[i + 3]!,
    inset: out[i + 4]!, top: out[i + 5]!, gap: out[i + 6]!, usesHeight: out[i + 7] === 1,
  })
  return hits
}

export function rustSweepFrames(rows: readonly PackedSweepRow[]): PackedSweepRowFrame[] {
  if (rows.length === 0) return []
  const w = wasm()
  const ptr = w.pg_input(rows.length * 3)
  const view = new Float64Array(w.memory.buffer, ptr, rows.length * 3)
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!
    view[i * 3] = r.length
    view[i * 3 + 1] = r.radius
    view[i * 3 + 2] = r.rise
  }
  const len = w.pg_sweep_frames(rows.length)
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  const frames: PackedSweepRowFrame[] = []
  for (let i = 0; i < rows.length; i++) {
    const o = i * SWEEP_FRAME_WORDS
    frames.push({
      row: rows[i]!,
      s0: out[o + 3]!,
      start: { x: out[o + 4]!, z: out[o + 5]!, y: out[o + 6]!, heading: out[o + 7]!, radius: out[o + 8]!, grade: out[o + 9]! },
      end: { x: out[o + 10]!, z: out[o + 11]!, y: out[o + 12]!, heading: out[o + 13]!, radius: out[o + 14]!, grade: out[o + 15]! },
      cx: out[o + 16]!,
      cz: out[o + 17]!,
      turn: out[o + 18]!,
      risePerRad: out[o + 19]!,
      grade: out[o + 20]!,
    })
  }
  return frames
}

export function rustSweepPoseAt(frames: readonly PackedSweepRowFrame[], s: number): PackedSweepPose | null {
  if (frames.length === 0) return null
  const w = wasm()
  writeSweepFrames(w, frames)
  const len = w.pg_sweep_pose_at(frames.length, s)
  if (len < 6) return null
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  return { x: out[0]!, z: out[1]!, y: out[2]!, heading: out[3]!, radius: out[4]!, grade: out[5]! }
}

export function rustSweepCandidatesAt(
  frames: readonly PackedSweepRowFrame[],
  width: number,
  lx: number,
  lz: number,
): { row: number; s: number; pose: PackedSweepPose; lateral: number }[] {
  if (frames.length === 0) return []
  const w = wasm()
  writeSweepFrames(w, frames)
  const len = w.pg_sweep_candidates_at(frames.length, width, lx, lz)
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  const cands: { row: number; s: number; pose: PackedSweepPose; lateral: number }[] = []
  for (let i = 0; i < len; i += 9) {
    cands.push({
      row: out[i]!,
      s: out[i + 1]!,
      pose: { x: out[i + 2]!, z: out[i + 3]!, y: out[i + 4]!, heading: out[i + 5]!, radius: out[i + 6]!, grade: out[i + 7]! },
      lateral: out[i + 8]!,
    })
  }
  return cands
}

export function rustSweepStations(frames: readonly PackedSweepRowFrame[], segRad: number): { s: number; row: number }[] {
  if (frames.length === 0) return []
  const w = wasm()
  writeSweepFrames(w, frames)
  const len = w.pg_sweep_stations(frames.length, segRad)
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  const stations: { s: number; row: number }[] = []
  for (let i = 0; i < len; i += 2) {
    stations.push({ s: out[i]!, row: out[i + 1]! })
  }
  return stations
}

// --- guard runs ---

export interface PackedWallInput {
  partRank: number
  origin: readonly [number, number, number]
  axis: readonly [number, number, number]
  hy: number
  hz: number
  spans: readonly [number, number][]
}

export function rustMergeGuardRuns(walls: readonly PackedWallInput[]): { wallIndex: number; spans: [number, number][] }[] {
  if (walls.length < 2) return []
  let total = 0
  for (const wall of walls) total += 10 + wall.spans.length * 2
  const w = wasm()
  const ptr = w.pg_input(total)
  const view = new Float64Array(w.memory.buffer, ptr, total)
  let off = 0
  for (const wall of walls) {
    view[off] = wall.partRank
    view[off + 1] = wall.origin[0]
    view[off + 2] = wall.origin[1]
    view[off + 3] = wall.origin[2]
    view[off + 4] = wall.axis[0]
    view[off + 5] = wall.axis[1]
    view[off + 6] = wall.axis[2]
    view[off + 7] = wall.hy
    view[off + 8] = wall.hz
    view[off + 9] = wall.spans.length
    off += 10
    for (const [lo, hi] of wall.spans) {
      view[off] = lo
      view[off + 1] = hi
      off += 2
    }
  }
  const len = w.pg_merge_guard_runs(walls.length)
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  const patches: { wallIndex: number; spans: [number, number][] }[] = []
  let i = 0
  while (i < len) {
    const wallIndex = out[i]!
    const spanCount = out[i + 1]!
    i += 2
    const spans: [number, number][] = []
    for (let k = 0; k < spanCount; k++) {
      spans.push([out[i]!, out[i + 1]!])
      i += 2
    }
    patches.push({ wallIndex, spans })
  }
  return patches
}

// --- deck colliders ---

export interface RustCurvedDeck {
  omega: number
  wedges: { points: { x: number; y: number; z: number }[]; flow: { x: number; y: number; z: number } }[]
  stubs: {
    hx: number; hy: number; hz: number
    lx: number; ly: number; lz: number
    qy: number; qw: number
    vx: number; vy: number; vz: number
  }[]
}

export function rustSdkCurvedDeckSubs(
  innerRadius: number,
  width: number,
  sweepDeg: number,
  speed: number,
  rotationY: number,
  stub: number,
): RustCurvedDeck {
  const w = wasm()
  const len = w.pg_sdk_curved_deck_subs(innerRadius, width, sweepDeg, speed, rotationY, stub)
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  const omega = out[0]!
  const wedgeCount = out[1]!
  const stubCount = out[2]!
  let off = 3
  const wedges: RustCurvedDeck['wedges'] = []
  for (let i = 0; i < wedgeCount; i++) {
    const points: { x: number; y: number; z: number }[] = []
    for (let k = 0; k < 8; k++) {
      points.push({ x: out[off]!, y: out[off + 1]!, z: out[off + 2]! })
      off += 3
    }
    const flow = { x: out[off]!, y: out[off + 1]!, z: out[off + 2]! }
    off += 3
    wedges.push({ points, flow })
  }
  const stubs: RustCurvedDeck['stubs'] = []
  for (let i = 0; i < stubCount; i++) {
    stubs.push({
      hx: out[off]!, hy: out[off + 1]!, hz: out[off + 2]!,
      lx: out[off + 3]!, ly: out[off + 4]!, lz: out[off + 5]!,
      qy: out[off + 6]!, qw: out[off + 7]!,
      vx: out[off + 8]!, vy: out[off + 9]!, vz: out[off + 10]!,
    })
    off += 11
  }
  return { omega, wedges, stubs }
}

export type RustSweepEntry =
  | { kind: 'linear'; vx: number; vy: number; vz: number; dir: { x: number; y: number; z: number } }
  | { kind: 'arc'; cx: number; cz: number; omega: number; rise: number; omegaPerSpeed: number }

export interface RustSweepDeck {
  entries: RustSweepEntry[]
  wedges: {
    row: number
    points: { x: number; y: number; z: number }[]
    flow: { x: number; y: number; z: number }
    normal: { x: number; y: number; z: number }
  }[]
}

export function rustSweepDeckSubs(
  frames: readonly PackedSweepRowFrame[],
  width: number,
  speed: number,
  worldX: number,
  worldZ: number,
  rotationY: number,
  thickness: number,
  maxSegmentDeg: number,
): RustSweepDeck {
  if (frames.length === 0 || width <= 0) return { entries: [], wedges: [] }
  const w = wasm()
  writeSweepFrames(w, frames)
  const len = w.pg_sweep_deck_subs(frames.length, width, speed, worldX, worldZ, rotationY, thickness, maxSegmentDeg)
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  const entryCount = out[0]!
  const wedgeCount = out[1]!
  let off = 2
  const entries: RustSweepEntry[] = []
  for (let i = 0; i < entryCount; i++) {
    if (out[off] === 0) {
      entries.push({
        kind: 'linear',
        vx: out[off + 1]!, vy: out[off + 2]!, vz: out[off + 3]!,
        dir: { x: out[off + 4]!, y: out[off + 5]!, z: out[off + 6]! },
      })
    } else {
      entries.push({
        kind: 'arc',
        cx: out[off + 1]!, cz: out[off + 2]!,
        omega: out[off + 3]!, rise: out[off + 4]!, omegaPerSpeed: out[off + 5]!,
      })
    }
    off += 7
  }
  const wedges: RustSweepDeck['wedges'] = []
  for (let i = 0; i < wedgeCount; i++) {
    const row = out[off]!
    off += 1
    const points: { x: number; y: number; z: number }[] = []
    for (let k = 0; k < 8; k++) {
      points.push({ x: out[off]!, y: out[off + 1]!, z: out[off + 2]! })
      off += 3
    }
    const flow = { x: out[off]!, y: out[off + 1]!, z: out[off + 2]! }
    const normal = { x: out[off + 3]!, y: out[off + 4]!, z: out[off + 5]! }
    off += 6
    wedges.push({ row, points, flow, normal })
  }
  return { entries, wedges }
}

// --- guard junction & kept segments ---

export function rustKeptSegments(x0: number, x1: number, openings: readonly [number, number][]): [number, number][] {
  if (x1 - x0 <= 1e-4) return []
  const w = wasm()
  const ptr = w.pg_input(openings.length * 2)
  const view = new Float64Array(w.memory.buffer, ptr, openings.length * 2)
  for (let i = 0; i < openings.length; i++) {
    const [a, b] = openings[i]!
    view[i * 2] = a
    view[i * 2 + 1] = b
  }
  const len = w.pg_kept_segments(x0, x1, openings.length)
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  const segs: [number, number][] = []
  for (let i = 0; i < len; i += 2) segs.push([out[i]!, out[i + 1]!])
  return segs
}

export function rustMitreCoefficient(ax: number, az: number, bx: number, bz: number): number {
  return wasm().pg_mitre_coefficient(ax, az, bx, bz)
}

export interface GuardOpener {
  faces?: readonly [number, number, number, number, number, number, number, number, number, number]
  ends: readonly { x: number; y: number; z: number; outX: number; outZ: number; faceWidth: number }[]
}

export type GuardCut = { side: 'left' | 'right' } & (
  | { kind: 'opening'; lo: number; hi: number }
  | { kind: 'mitre'; x: number; c: number }
  | { kind: 'rail'; x: number; mitre: number; cope: number; front: boolean }
)

/** Send the host profile once. Only contacting pairs return cut records. */
export function rustGuardJunctions(
  host: { position: readonly number[]; rotationY: number },
  frame: { bedLo: number; bedHi: number; hw: number; slope: number },
  rise: number, path: PackedBeltPath | undefined, openers: readonly GuardOpener[],
  tolerance: number, contactHeight: number,
): Map<number, GuardCut[]> {
  let words = 10 + (path ? packedPathLen(path) : 0)
  for (const op of openers) words += 2 + (op.faces ? 10 : 0) + op.ends.length * 6
  const w = wasm()
  const ptr = w.pg_input(words)
  const data = new Float64Array(w.memory.buffer, ptr, words)
  data.set(host.position)
  data.set([host.rotationY, frame.bedLo, frame.bedHi, frame.hw, frame.slope, rise, path ? 1 : 0], 3)
  let at = 10
  if (path) at += writePathInto(data.subarray(at), path)
  for (const op of openers) {
    data[at++] = op.ends.length
    data[at++] = op.faces ? 1 : 0
    if (op.faces) {
      data.set(op.faces, at)
      at += 10
    }
    for (const e of op.ends) {
      data[at++] = e.x
      data[at++] = e.y
      data[at++] = e.z
      data[at++] = e.outX
      data[at++] = e.outZ
      data[at++] = e.faceWidth
    }
  }
  const len = w.pg_guard_junctions(tolerance, contactHeight)
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  const hits = new Map<number, GuardCut[]>()
  for (let i = 0; i < len;) {
    const index = out[i++]!
    let cuts = hits.get(index)
    if (!cuts) hits.set(index, cuts = [])
    const kind = out[i++]!
    const side = out[i++]! < 0 ? 'left' : 'right'
    const x = out[i++]!
    const c = out[i++]!
    if (kind === 0) cuts.push({ side, kind: 'opening', lo: x, hi: c })
    else if (kind === 1) cuts.push({ side, kind: 'mitre', x, c })
    else cuts.push({ side, kind: 'rail', x, mitre: c, cope: out[i++]!, front: out[i++]! > 0 })
  }
  return hits
}

// --- guard walls ---

export interface RustGuardWall {
  side: -1 | 1
  index: number
  pos: [number, number, number]
  quat: [number, number, number, number]
  halfLen: number
  hy: number
  hz: number
}

function readGuardWalls(w: WasmPartGeometry, len: number): RustGuardWall[] {
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  const walls: RustGuardWall[] = []
  for (let i = 0; i < len; i += 12) {
    walls.push({
      side: out[i]! < 0 ? -1 : 1,
      index: out[i + 1]!,
      pos: [out[i + 2]!, out[i + 3]!, out[i + 4]!],
      quat: [out[i + 5]!, out[i + 6]!, out[i + 7]!, out[i + 8]!],
      halfLen: out[i + 9]!,
      hy: out[i + 10]!,
      hz: out[i + 11]!,
    })
  }
  return walls
}

export function rustBeltGuardWalls(
  segments: readonly BeltSegmentSpec[],
  height: number,
  width: number,
  guardHeight: number,
  leftGuard: boolean,
  rightGuard: boolean,
  pos: readonly [number, number, number],
  rotationY: number,
  leftTrims: readonly [number, number][],
  rightTrims: readonly [number, number][],
  leftOpeningsS: readonly [number, number][],
  rightOpeningsS: readonly [number, number][],
): RustGuardWall[] {
  const total = 14 + (segments.length + leftTrims.length + rightTrims.length + leftOpeningsS.length + rightOpeningsS.length) * 2
  const w = wasm()
  const ptr = w.pg_input(total)
  const view = new Float64Array(w.memory.buffer, ptr, total)
  view[0] = height
  view[1] = width
  view[2] = guardHeight
  view[3] = leftGuard ? 1 : 0
  view[4] = rightGuard ? 1 : 0
  view[5] = pos[0]
  view[6] = pos[1]
  view[7] = pos[2]
  view[8] = rotationY
  view[9] = segments.length
  view[10] = leftTrims.length
  view[11] = rightTrims.length
  view[12] = leftOpeningsS.length
  view[13] = rightOpeningsS.length
  let off = 14
  for (const s of segments) {
    view[off] = s.length
    view[off + 1] = s.tiltDeg
    off += 2
  }
  for (const pairs of [leftTrims, rightTrims, leftOpeningsS, rightOpeningsS]) {
    for (const [a, b] of pairs) {
      view[off] = a
      view[off + 1] = b
      off += 2
    }
  }
  return readGuardWalls(w, w.pg_belt_guard_walls())
}

export function rustCurvedGuardWalls(
  innerRadius: number,
  width: number,
  sweepDeg: number,
  guardHeight: number,
  innerGuard: boolean,
  outerGuard: boolean,
  stub: number,
  pos: readonly [number, number, number],
  rotationY: number,
): RustGuardWall[] {
  const w = wasm()
  const ptr = w.pg_input(11)
  const view = new Float64Array(w.memory.buffer, ptr, 11)
  view[0] = innerRadius
  view[1] = width
  view[2] = sweepDeg
  view[3] = guardHeight
  view[4] = innerGuard ? 1 : 0
  view[5] = outerGuard ? 1 : 0
  view[6] = stub
  view[7] = pos[0]
  view[8] = pos[1]
  view[9] = pos[2]
  view[10] = rotationY
  return readGuardWalls(w, w.pg_curved_guard_walls())
}

export function rustSweptGuardWalls(
  frames: readonly PackedSweepRowFrame[],
  width: number,
  guardHeight: number,
  leftGuard: boolean,
  rightGuard: boolean,
  pos: readonly [number, number, number],
  rotationY: number,
): RustGuardWall[] {
  if (frames.length === 0 || (!leftGuard && !rightGuard)) return []
  const total = 9 + frames.length * SWEEP_FRAME_WORDS
  const w = wasm()
  const ptr = w.pg_input(total)
  const view = new Float64Array(w.memory.buffer, ptr, total)
  view[0] = width
  view[1] = guardHeight
  view[2] = leftGuard ? 1 : 0
  view[3] = rightGuard ? 1 : 0
  view[4] = pos[0]
  view[5] = pos[1]
  view[6] = pos[2]
  view[7] = rotationY
  view[8] = frames.length
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i]!
    const o = 9 + i * SWEEP_FRAME_WORDS
    view[o] = f.row.length
    view[o + 1] = f.row.radius
    view[o + 2] = f.row.rise
    view[o + 3] = f.s0
    view[o + 4] = f.start.x
    view[o + 5] = f.start.z
    view[o + 6] = f.start.y
    view[o + 7] = f.start.heading
    view[o + 8] = f.start.radius
    view[o + 9] = f.start.grade
    view[o + 10] = f.end.x
    view[o + 11] = f.end.z
    view[o + 12] = f.end.y
    view[o + 13] = f.end.heading
    view[o + 14] = f.end.radius
    view[o + 15] = f.end.grade
    view[o + 16] = f.cx
    view[o + 17] = f.cz
    view[o + 18] = f.turn
    view[o + 19] = f.risePerRad
    view[o + 20] = f.grade
  }
  return readGuardWalls(w, w.pg_swept_guard_walls())
}

// --- flex path ---

function writeFlexPoints(w: WasmPartGeometry, points: readonly (readonly number[])[]): number {
  const valid: [number, number][] = []
  for (const p of points) {
    if (Number.isFinite(p[0]) && Number.isFinite(p[1])) valid.push([p[0]!, p[1]!])
  }
  const ptr = w.pg_input(valid.length * 2)
  const view = new Float64Array(w.memory.buffer, ptr, valid.length * 2)
  for (let i = 0; i < valid.length; i++) {
    view[i * 2] = valid[i]![0]
    view[i * 2 + 1] = valid[i]![1]
  }
  return valid.length
}

export function rustFlexPolyline(points: readonly (readonly number[])[]): [number, number][] {
  const w = wasm()
  const count = writeFlexPoints(w, points)
  const len = w.pg_flex_polyline(count)
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  const poly: [number, number][] = []
  for (let i = 0; i < len; i += 2) poly.push([out[i]!, out[i + 1]!])
  return poly
}

export function rustFlexStations(
  points: readonly (readonly number[])[],
  n: number,
): { stations: [number, number][]; headings: number[]; turns: number[]; pitch: number; maxHinge: number } {
  const w = wasm()
  const count = writeFlexPoints(w, points)
  const len = w.pg_flex_stations(count, n)
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  const pitch = out[0]!
  const maxHinge = out[1]!
  let off = 2
  const stations: [number, number][] = []
  for (let i = 0; i <= n; i++) {
    stations.push([out[off]!, out[off + 1]!])
    off += 2
  }
  const headings: number[] = []
  for (let i = 0; i < n; i++) headings.push(out[off + i]!)
  off += n
  const turns: number[] = []
  for (let i = 0; i < n; i++) turns.push(out[off + i]!)
  return { stations, headings, turns, pitch, maxHinge }
}

// --- guard holes & non-conveyor snap ---

export interface GuardHoleBeam {
  readonly a: readonly [number, number, number]
  readonly b: readonly [number, number, number]
  readonly lens: number
}

function readGuardHoles(w: WasmPartGeometry, len: number): { left: [number, number][]; right: [number, number][] } {
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  const leftCount = out[0]!
  const left: [number, number][] = []
  const right: [number, number][] = []
  let o = 1
  for (let i = 0; i < leftCount; i++) {
    left.push([out[o]!, out[o + 1]!])
    o += 2
  }
  while (o + 1 < len) {
    right.push([out[o]!, out[o + 1]!])
    o += 2
  }
  return { left, right }
}

export function rustStraightGuardHoles(params: {
  position: readonly [number, number, number]
  rotationY: number
  hw: number
  slope: number
  rise: number
  leftSpan: readonly [number, number]
  rightSpan: readonly [number, number]
  leftUp: boolean
  rightUp: boolean
  guardHeight: number
  guardPlane: number
  holeRadius: number
  holePanel: number
  reach: number
  path?: PackedBeltPath
  beams: readonly GuardHoleBeam[]
}): { left: [number, number][]; right: [number, number][] } {
  const w = wasm()
  const pathLen = params.path ? packedPathLen(params.path) : 0
  const total = 19 + pathLen + params.beams.length * 7
  const ptr = w.pg_input(total)
  const v = new Float64Array(w.memory.buffer, ptr, total)
  v[0] = params.position[0]; v[1] = params.position[1]; v[2] = params.position[2]
  v[3] = params.rotationY
  v[4] = params.hw
  v[5] = params.slope
  v[6] = params.rise
  v[7] = params.leftSpan[0]; v[8] = params.leftSpan[1]
  v[9] = params.rightSpan[0]; v[10] = params.rightSpan[1]
  v[11] = params.leftUp ? 1 : 0
  v[12] = params.rightUp ? 1 : 0
  v[13] = params.guardHeight
  v[14] = params.guardPlane
  v[15] = params.holeRadius
  v[16] = params.holePanel
  v[17] = params.reach
  v[18] = params.path ? 1 : 0
  let o = 19
  if (params.path) o += writePathInto(v.subarray(o), params.path)
  for (const b of params.beams) {
    v[o++] = b.a[0]; v[o++] = b.a[1]; v[o++] = b.a[2]
    v[o++] = b.b[0]; v[o++] = b.b[1]; v[o++] = b.b[2]
    v[o++] = b.lens
  }
  return readGuardHoles(w, w.pg_straight_guard_holes())
}

export function rustCurvedGuardHoles(params: {
  position: readonly [number, number, number]
  rotationY: number
  innerRadius: number
  width: number
  sweep: number
  innerUp: boolean
  outerUp: boolean
  guardHeight: number
  guardPlane: number
  holeRadius: number
  holePanel: number
  reach: number
  beams: readonly GuardHoleBeam[]
}): { left: [number, number][]; right: [number, number][] } {
  const w = wasm()
  const total = 14 + params.beams.length * 7
  const ptr = w.pg_input(total)
  const v = new Float64Array(w.memory.buffer, ptr, total)
  v[0] = params.position[0]; v[1] = params.position[1]; v[2] = params.position[2]
  v[3] = params.rotationY
  v[4] = params.innerRadius
  v[5] = params.width
  v[6] = params.sweep
  v[7] = params.innerUp ? 1 : 0
  v[8] = params.outerUp ? 1 : 0
  v[9] = params.guardHeight
  v[10] = params.guardPlane
  v[11] = params.holeRadius
  v[12] = params.holePanel
  v[13] = params.reach
  let o = 14
  for (const b of params.beams) {
    v[o++] = b.a[0]; v[o++] = b.a[1]; v[o++] = b.a[2]
    v[o++] = b.b[0]; v[o++] = b.b[1]; v[o++] = b.b[2]
    v[o++] = b.lens
  }
  return readGuardHoles(w, w.pg_curved_guard_holes())
}

export function rustFlushOnEdges(
  px: number,
  pz: number,
  proposedYaw: number,
  targetYaw: number,
  threshold: number,
  rotWeight: number,
  corners: boolean,
  edges: readonly { ax: number; az: number; bx: number; bz: number; outX: number; outZ: number }[],
  faces: readonly { c: { x: number; z: number }; out: { x: number; z: number }; alongHalf: number }[],
): { x: number; z: number; yaw: number; rot: number; move: number; jx: number; jz: number } | null {
  const w = wasm()
  const total = 7 + edges.length * 6 + faces.length * 5
  const ptr = w.pg_input(total)
  const v = new Float64Array(w.memory.buffer, ptr, total)
  v[0] = px; v[1] = pz; v[2] = proposedYaw; v[3] = targetYaw
  v[4] = threshold; v[5] = rotWeight; v[6] = corners ? 1 : 0
  let o = 7
  for (const e of edges) {
    v[o++] = e.ax; v[o++] = e.az; v[o++] = e.bx; v[o++] = e.bz; v[o++] = e.outX; v[o++] = e.outZ
  }
  for (const f of faces) {
    v[o++] = f.c.x; v[o++] = f.c.z; v[o++] = f.out.x; v[o++] = f.out.z; v[o++] = f.alongHalf
  }
  const len = w.pg_flush_on_edges(edges.length, faces.length)
  if (len < 7) return null
  const out = new Float64Array(w.memory.buffer, w.pg_output(), 7)
  return { x: out[0]!, z: out[1]!, yaw: out[2]!, rot: out[3]!, move: out[4]!, jx: out[5]!, jz: out[6]! }
}

export function rustSurfaceRestPose(
  fp: { hx: number; hz: number; y0: number; y1: number; cx?: number; cz?: number },
  rot: readonly [number, number, number],
  point: readonly [number, number, number],
  normal: readonly [number, number, number],
): [number, number, number] {
  const w = wasm()
  const ptr = w.pg_input(15)
  const v = new Float64Array(w.memory.buffer, ptr, 15)
  v[0] = fp.hx; v[1] = fp.hz; v[2] = fp.y0; v[3] = fp.y1; v[4] = fp.cx ?? 0; v[5] = fp.cz ?? 0
  v[6] = rot[0]; v[7] = rot[1]; v[8] = rot[2]
  v[9] = point[0]; v[10] = point[1]; v[11] = point[2]
  v[12] = normal[0]; v[13] = normal[1]; v[14] = normal[2]
  w.pg_surface_rest_pose()
  const out = new Float64Array(w.memory.buffer, w.pg_output(), 3)
  return [out[0]!, out[1]!, out[2]!]
}

export function rustSurfaceAlignPose(
  fp: { hx: number; hz: number; y0: number; y1: number; cx?: number; cz?: number },
  point: readonly [number, number, number],
  normal: readonly [number, number, number],
  alignAxis: number,
  extraYaw: number,
): { position: [number, number, number]; rotationX: number; rotationY: number; rotationZ: number } {
  const w = wasm()
  const ptr = w.pg_input(13)
  const v = new Float64Array(w.memory.buffer, ptr, 13)
  v[0] = fp.hx; v[1] = fp.hz; v[2] = fp.y0; v[3] = fp.y1; v[4] = fp.cx ?? 0; v[5] = fp.cz ?? 0
  v[6] = point[0]; v[7] = point[1]; v[8] = point[2]
  v[9] = normal[0]; v[10] = normal[1]; v[11] = normal[2]
  v[12] = extraYaw
  w.pg_surface_align_pose(alignAxis)
  const out = new Float64Array(w.memory.buffer, w.pg_output(), 6)
  return { position: [out[0]!, out[1]!, out[2]!], rotationX: out[3]!, rotationY: out[4]!, rotationZ: out[5]! }
}
