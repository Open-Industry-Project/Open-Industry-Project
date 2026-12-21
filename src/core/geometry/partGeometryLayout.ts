import { partGeometryWasm } from './partGeometryKernel'

export interface FootprintRect {
  hx: number
  hz: number
  y0: number
  y1: number
  cx?: number
  cz?: number
}

export function rustBodyOverlapsXZ(
  mx: number,
  mz: number,
  myaw: number,
  fm: FootprintRect,
  tx: number,
  tz: number,
  tyaw: number,
  ft: FootprintRect,
): boolean {
  const w = partGeometryWasm()
  const ptr = w.pg_input(14)
  const v = new Float64Array(w.memory.buffer, ptr, 14)
  v[0] = mx; v[1] = mz; v[2] = myaw
  v[3] = fm.cx ?? 0; v[4] = fm.cz ?? 0; v[5] = fm.hx; v[6] = fm.hz
  v[7] = tx; v[8] = tz; v[9] = tyaw
  v[10] = ft.cx ?? 0; v[11] = ft.cz ?? 0; v[12] = ft.hx; v[13] = ft.hz
  return w.pg_body_overlaps_xz() !== 0
}

export function rustSnapChain(
  px: number,
  py: number,
  pz: number,
  pyaw: number,
  mLen: number,
  tx: number,
  ty: number,
  tz: number,
  tyaw: number,
  tLen: number,
  reach: number,
  heightTol: number,
  heightWeight: number,
): {
  x: number; y: number; z: number; yaw: number; cost: number
  jx: number; jy: number; jz: number
  isCorner: boolean; movingPlusEnd: boolean; targetPlusEnd: boolean
} | null {
  const w = partGeometryWasm()
  const ptr = w.pg_input(13)
  const v = new Float64Array(w.memory.buffer, ptr, 13)
  v[0] = px; v[1] = py; v[2] = pz; v[3] = pyaw; v[4] = mLen
  v[5] = tx; v[6] = ty; v[7] = tz; v[8] = tyaw; v[9] = tLen
  v[10] = reach; v[11] = heightTol; v[12] = heightWeight
  if (w.pg_snap_chain() < 11) return null
  const out = new Float64Array(w.memory.buffer, w.pg_output(), 11)
  return {
    x: out[0]!, y: out[1]!, z: out[2]!, yaw: out[3]!, cost: out[4]!,
    jx: out[5]!, jy: out[6]!, jz: out[7]!,
    isCorner: out[8]! !== 0, movingPlusEnd: out[9]! !== 0, targetPlusEnd: out[10]! !== 0,
  }
}

export function rustSnapEdgeMount(
  px: number,
  py: number,
  pz: number,
  tx: number,
  ty: number,
  tz: number,
  tyaw: number,
  dLen: number,
  dWid: number,
  along: number,
  outwardOffset: number,
  reach: number,
  heightTol: number,
  heightWeight: number,
): { x: number; y: number; z: number; yaw: number; cost: number; jx: number; jy: number; jz: number } | null {
  const w = partGeometryWasm()
  const ptr = w.pg_input(14)
  const v = new Float64Array(w.memory.buffer, ptr, 14)
  v[0] = px; v[1] = py; v[2] = pz
  v[3] = tx; v[4] = ty; v[5] = tz; v[6] = tyaw
  v[7] = dLen; v[8] = dWid; v[9] = along; v[10] = outwardOffset
  v[11] = reach; v[12] = heightTol; v[13] = heightWeight
  if (w.pg_snap_edge_mount() < 8) return null
  const out = new Float64Array(w.memory.buffer, w.pg_output(), 8)
  return { x: out[0]!, y: out[1]!, z: out[2]!, yaw: out[3]!, cost: out[4]!, jx: out[5]!, jy: out[6]!, jz: out[7]! }
}

export function rustSnapEdgeMountInto(
  px: number,
  py: number,
  pz: number,
  tx: number,
  ty: number,
  tz: number,
  tyaw: number,
  dLen: number,
  dWid: number,
  width: number,
  atX: number,
  atZ: number,
  baseY: number,
  reach: number,
  heightTol: number,
  heightWeight: number,
): { x: number; y: number; z: number; yaw: number; cost: number; jx: number; jy: number; jz: number } | null {
  const w = partGeometryWasm()
  const ptr = w.pg_input(16)
  const v = new Float64Array(w.memory.buffer, ptr, 16)
  v[0] = px; v[1] = py; v[2] = pz
  v[3] = tx; v[4] = ty; v[5] = tz; v[6] = tyaw
  v[7] = dLen; v[8] = dWid; v[9] = width; v[10] = atX; v[11] = atZ; v[12] = baseY
  v[13] = reach; v[14] = heightTol; v[15] = heightWeight
  if (w.pg_snap_edge_mount_into() < 8) return null
  const out = new Float64Array(w.memory.buffer, w.pg_output(), 8)
  return { x: out[0]!, y: out[1]!, z: out[2]!, yaw: out[3]!, cost: out[4]!, jx: out[5]!, jy: out[6]!, jz: out[7]! }
}

export function rustSnapFaceMount(params: {
  px: number; py: number; pz: number; pyaw: number; tiltX: number; tiltZ: number
  mFp: FootprintRect
  atX: number; atY: number; atZ: number; yOffset: number; outwardOffset: number; faceOut: boolean
  tx: number; ty: number; tz: number; tyaw: number
  tFp: FootprintRect
  isConveyor: boolean
  faceThreshold: number; rotWeight: number; topReach: number; minYOverlap: number
}): {
  x: number; y: number; z: number; rx: number; ry: number; rz: number
  cost: number; jx: number; jy: number; jz: number; override: boolean; faceIdx: number
} | null {
  const w = partGeometryWasm()
  const ptr = w.pg_input(31)
  const v = new Float64Array(w.memory.buffer, ptr, 31)
  v[0] = params.px; v[1] = params.py; v[2] = params.pz
  v[3] = params.pyaw; v[4] = params.tiltX; v[5] = params.tiltZ
  v[6] = params.mFp.cx ?? 0; v[7] = params.mFp.cz ?? 0; v[8] = params.mFp.hx; v[9] = params.mFp.hz
  v[10] = params.atX; v[11] = params.atY; v[12] = params.atZ; v[13] = params.yOffset; v[14] = params.outwardOffset
  v[15] = params.faceOut ? 1 : 0
  v[16] = params.tx; v[17] = params.ty; v[18] = params.tz; v[19] = params.tyaw
  v[20] = params.tFp.cx ?? 0; v[21] = params.tFp.cz ?? 0; v[22] = params.tFp.hx; v[23] = params.tFp.hz
  v[24] = params.tFp.y0; v[25] = params.tFp.y1
  v[26] = params.isConveyor ? 1 : 0
  v[27] = params.faceThreshold; v[28] = params.rotWeight; v[29] = params.topReach; v[30] = params.minYOverlap
  if (w.pg_snap_face_mount() < 12) return null
  const out = new Float64Array(w.memory.buffer, w.pg_output(), 12)
  return {
    x: out[0]!, y: out[1]!, z: out[2]!,
    rx: out[3]!, ry: out[4]!, rz: out[5]!,
    cost: out[6]!, jx: out[7]!, jy: out[8]!, jz: out[9]!,
    override: out[10]! !== 0, faceIdx: out[11]!,
  }
}

export function rustRailPickContact(
  px: number,
  pz: number,
  tx: number,
  tz: number,
  tyaw: number,
  x0: number,
  x1: number,
  width: number,
): {
  a: { x: number; z: number }
  b: { x: number; z: number }
  outward: { x: number; z: number }
  contact: { x: number; z: number }
} {
  const w = partGeometryWasm()
  const ptr = w.pg_input(8)
  const v = new Float64Array(w.memory.buffer, ptr, 8)
  v[0] = px; v[1] = pz; v[2] = tx; v[3] = tz; v[4] = tyaw; v[5] = x0; v[6] = x1; v[7] = width
  w.pg_rail_pick_contact()
  const out = new Float64Array(w.memory.buffer, w.pg_output(), 8)
  return {
    a: { x: out[0]!, z: out[1]! },
    b: { x: out[2]!, z: out[3]! },
    outward: { x: out[4]!, z: out[5]! },
    contact: { x: out[6]!, z: out[7]! },
  }
}

export function rustSeatOnRail(params: {
  px: number; py: number; pz: number; pyaw: number
  mFp: FootprintRect
  atX: number; atY: number; atZ: number; yOffset: number; outwardOffset: number; faceInward: boolean
  cx: number; guardY: number; cz: number
  outX: number; outZ: number
  tx: number; tz: number; tyaw: number
  tFp: FootprintRect
  visibleThreshold: number; facingDot: number
}): { x: number; y: number; z: number; yaw: number; cost: number; jx: number; jy: number; jz: number; override: boolean } | null {
  const w = partGeometryWasm()
  const ptr = w.pg_input(28)
  const v = new Float64Array(w.memory.buffer, ptr, 28)
  v[0] = params.px; v[1] = params.py; v[2] = params.pz; v[3] = params.pyaw
  v[4] = params.mFp.cx ?? 0; v[5] = params.mFp.cz ?? 0; v[6] = params.mFp.hx; v[7] = params.mFp.hz
  v[8] = params.atX; v[9] = params.atY; v[10] = params.atZ; v[11] = params.yOffset; v[12] = params.outwardOffset
  v[13] = params.faceInward ? 1 : 0
  v[14] = params.cx; v[15] = params.guardY; v[16] = params.cz
  v[17] = params.outX; v[18] = params.outZ
  v[19] = params.tx; v[20] = params.tz; v[21] = params.tyaw
  v[22] = params.tFp.cx ?? 0; v[23] = params.tFp.cz ?? 0; v[24] = params.tFp.hx; v[25] = params.tFp.hz
  v[26] = params.visibleThreshold; v[27] = params.facingDot
  if (w.pg_seat_on_rail() < 9) return null
  const out = new Float64Array(w.memory.buffer, w.pg_output(), 9)
  return {
    x: out[0]!, y: out[1]!, z: out[2]!, yaw: out[3]!, cost: out[4]!,
    jx: out[5]!, jy: out[6]!, jz: out[7]!, override: out[8]! !== 0,
  }
}

export function rustSnapTrack(params: {
  px: number; py: number; pz: number; pyaw: number
  tx: number; tyBase: number; tz: number; tyaw: number
  hostLen: number; hostWid: number; targetLocalY: number; pitch: number
  isLanes: boolean; chains: number; authoredSpacing: number; paramLo: number; paramHi: number
  engageDist: number; heightTol: number; visibleThreshold: number; heightWeight: number
  stations: readonly number[]
}): { x: number; y: number; z: number; yaw: number; cost: number; jx: number; jy: number; jz: number; spacing: number } | null {
  const w = partGeometryWasm()
  const total = 21 + params.stations.length
  const ptr = w.pg_input(total)
  const v = new Float64Array(w.memory.buffer, ptr, total)
  v[0] = params.px; v[1] = params.py; v[2] = params.pz; v[3] = params.pyaw
  v[4] = params.tx; v[5] = params.tyBase; v[6] = params.tz; v[7] = params.tyaw
  v[8] = params.hostLen; v[9] = params.hostWid; v[10] = params.targetLocalY; v[11] = params.pitch
  v[12] = params.isLanes ? 1 : 0
  v[13] = params.chains; v[14] = params.authoredSpacing; v[15] = params.paramLo; v[16] = params.paramHi
  v[17] = params.engageDist; v[18] = params.heightTol; v[19] = params.visibleThreshold; v[20] = params.heightWeight
  for (let i = 0; i < params.stations.length; i++) v[21 + i] = params.stations[i]!
  if (w.pg_snap_track() < 9) return null
  const out = new Float64Array(w.memory.buffer, w.pg_output(), 9)
  return {
    x: out[0]!, y: out[1]!, z: out[2]!, yaw: out[3]!, cost: out[4]!,
    jx: out[5]!, jy: out[6]!, jz: out[7]!, spacing: out[8]!,
  }
}

export function rustRollerStations(
  px: number,
  pz: number,
  yaw: number,
  lo: number,
  hi: number,
  radius: number,
  pitch: number,
  anchor: readonly [number, number, number] | null,
  nudgeLo: boolean,
  nudgeHi: boolean,
): number[] {
  const w = partGeometryWasm()
  const ptr = w.pg_input(12)
  const v = new Float64Array(w.memory.buffer, ptr, 12)
  v[0] = px; v[1] = pz; v[2] = yaw; v[3] = lo; v[4] = hi; v[5] = radius; v[6] = pitch
  v[7] = anchor !== null ? 1 : 0
  v[8] = anchor ? anchor[0] : 0
  v[9] = anchor ? anchor[2] : 0
  v[10] = nudgeLo ? 1 : 0
  v[11] = nudgeHi ? 1 : 0
  const len = w.pg_roller_stations()
  if (!len) return []
  return Array.from(new Float64Array(w.memory.buffer, w.pg_output(), len))
}

export interface RollerGridNodePack {
  isStraight: boolean
  isCurve: boolean
  axleBack: number
  axis: { x: number; z: number }
  rise: number
  center: { x: number; z: number }
  ends: readonly { end: 'front' | 'back'; x: number; y: number; z: number }[]
}

export function rustResolveRollerGrids(nodes: readonly RollerGridNodePack[]): {
  index: number
  anchor: [number, number, number] | null
  nudgeLo: boolean
  nudgeHi: boolean
}[] {
  if (!nodes.length) return []
  const w = partGeometryWasm()
  let total = 0
  for (const n of nodes) total += 9 + n.ends.length * 4
  const ptr = w.pg_input(total)
  const v = new Float64Array(w.memory.buffer, ptr, total)
  let o = 0
  for (const n of nodes) {
    v[o++] = n.isStraight ? 1 : 0
    v[o++] = n.isCurve ? 1 : 0
    v[o++] = n.axleBack
    v[o++] = n.axis.x
    v[o++] = n.axis.z
    v[o++] = n.rise
    v[o++] = n.center.x
    v[o++] = n.center.z
    v[o++] = n.ends.length
    for (const e of n.ends) {
      v[o++] = e.end === 'front' ? 1 : 0
      v[o++] = e.x
      v[o++] = e.y
      v[o++] = e.z
    }
  }
  const len = w.pg_resolve_roller_grids(nodes.length)
  if (!len) return []
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  const res: { index: number; anchor: [number, number, number] | null; nudgeLo: boolean; nudgeHi: boolean }[] = []
  for (let i = 0; i < len; i += 7) {
    res.push({
      index: out[i]!,
      anchor: out[i + 1]! !== 0 ? [out[i + 2]!, out[i + 3]!, out[i + 4]!] : null,
      nudgeLo: out[i + 5]! !== 0,
      nudgeHi: out[i + 6]! !== 0,
    })
  }
  return res
}

export function rustStructureConnections(
  platforms: readonly { px: number; py: number; pz: number; yaw: number; hl: number; hw: number }[],
  guests: readonly {
    px: number; py: number; pz: number; yaw: number; width: number
    at: readonly [number, number, number]
    facingInto: boolean; opens: boolean; notch: boolean; lift: boolean
  }[],
): {
  platforms: {
    hostIndex: number
    posX: [number, number][]
    negX: [number, number][]
    posZ: [number, number][]
    negZ: [number, number][]
    notches: { x0: number; x1: number; z0: number; z1: number }[]
  }[]
  lifts: [guestIndex: number, lift: number][]
} {
  if (!platforms.length || !guests.length) return { platforms: [], lifts: [] }
  const w = partGeometryWasm()
  const total = platforms.length * 6 + guests.length * 9
  const ptr = w.pg_input(total)
  const v = new Float64Array(w.memory.buffer, ptr, total)
  let o = 0
  for (const p of platforms) {
    v[o++] = p.px; v[o++] = p.py; v[o++] = p.pz; v[o++] = p.yaw; v[o++] = p.hl; v[o++] = p.hw
  }
  for (const g of guests) {
    v[o++] = g.px; v[o++] = g.py; v[o++] = g.pz; v[o++] = g.yaw; v[o++] = g.width
    v[o++] = g.at[0]; v[o++] = g.at[1]; v[o++] = g.at[2]
    v[o++] = (g.facingInto ? 1 : 0) | (g.opens ? 2 : 0) | (g.notch ? 4 : 0) | (g.lift ? 8 : 0)
  }
  const len = w.pg_structure_connections(platforms.length, guests.length)
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  let k = 0
  const hostCount = out[k++]!
  const outPlatforms = []
  const readRanges = (): [number, number][] => {
    const n = out[k++]!
    const list: [number, number][] = []
    for (let i = 0; i < n; i++) list.push([out[k++]!, out[k++]!])
    return list
  }
  for (let i = 0; i < hostCount; i++) {
    const hostIndex = out[k++]!
    const posX = readRanges()
    const negX = readRanges()
    const posZ = readRanges()
    const negZ = readRanges()
    const notchCount = out[k++]!
    const notches = []
    for (let j = 0; j < notchCount; j++) {
      notches.push({ x0: out[k++]!, x1: out[k++]!, z0: out[k++]!, z1: out[k++]! })
    }
    outPlatforms.push({ hostIndex, posX, negX, posZ, negZ, notches })
  }
  const liftCount = out[k++]!
  const lifts: [number, number][] = []
  for (let i = 0; i < liftCount; i++) lifts.push([out[k++]!, out[k++]!])
  return { platforms: outPlatforms, lifts }
}

export function rustCutPostDeltas(
  deltas: readonly (readonly number[])[],
  axis: number,
  openings: readonly (readonly [number, number])[],
): { kept: number[][]; framing: number[][] } {
  const w = partGeometryWasm()
  const total = deltas.length * 3 + openings.length * 2
  const ptr = w.pg_input(total)
  const v = new Float64Array(w.memory.buffer, ptr, total)
  let o = 0
  for (const d of deltas) {
    v[o++] = d[0] ?? 0; v[o++] = d[1] ?? 0; v[o++] = d[2] ?? 0
  }
  for (const [a, b] of openings) {
    v[o++] = a; v[o++] = b
  }
  const len = w.pg_cut_post_deltas(deltas.length, axis)
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  let k = 0
  const keptCount = out[k++]!
  const kept: number[][] = []
  for (let i = 0; i < keptCount; i++) kept.push([out[k++]!, out[k++]!, out[k++]!])
  const frameCount = out[k++]!
  const framing: number[][] = []
  for (let i = 0; i < frameCount; i++) framing.push([out[k++]!, out[k++]!, out[k++]!])
  return { kept, framing }
}

export function rustDeckStripRects(
  hl: number,
  hw: number,
  notches: readonly { x0: number; x1: number; z0: number; z1: number }[],
): { x0: number; x1: number; z0: number; z1: number }[] {
  const w = partGeometryWasm()
  const total = notches.length * 4
  const ptr = w.pg_input(total)
  const v = new Float64Array(w.memory.buffer, ptr, total)
  let o = 0
  for (const n of notches) {
    v[o++] = n.x0; v[o++] = n.x1; v[o++] = n.z0; v[o++] = n.z1
  }
  const len = w.pg_deck_strip_rects(hl, hw)
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  const rects: { x0: number; x1: number; z0: number; z1: number }[] = []
  for (let i = 0; i < len; i += 4) {
    rects.push({ x0: out[i]!, x1: out[i + 1]!, z0: out[i + 2]!, z1: out[i + 3]! })
  }
  return rects
}

export function rustStraightGuardOpenings(
  specs: readonly { arcStart: number; arcEnd: number; side: 'left' | 'right' | 'both' }[],
  length: number,
): { left: [number, number][]; right: [number, number][] } {
  if (!specs.length) return { left: [], right: [] }
  const w = partGeometryWasm()
  const total = specs.length * 3
  const ptr = w.pg_input(total)
  const v = new Float64Array(w.memory.buffer, ptr, total)
  let o = 0
  for (const s of specs) {
    v[o++] = s.arcStart
    v[o++] = s.arcEnd
    v[o++] = s.side === 'left' ? -1 : s.side === 'right' ? 1 : 0
  }
  const len = w.pg_straight_guard_openings(length)
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  const leftCount = out[0]!
  const left: [number, number][] = []
  const right: [number, number][] = []
  let k = 1
  for (let i = 0; i < leftCount; i++) left.push([out[k++]!, out[k++]!])
  while (k < len) right.push([out[k++]!, out[k++]!])
  return { left, right }
}

const PALLET_KINDS = ['deck', 'stringer', 'block', 'runner'] as const

export function rustPalletPieces(
  length: number,
  width: number,
  height: number,
): { kind: 'deck' | 'stringer' | 'block' | 'runner'; center: [number, number, number]; half: [number, number, number] }[] {
  const w = partGeometryWasm()
  const len = w.pg_pallet_pieces(length, width, height)
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  const pieces = []
  for (let i = 0; i < len; i += 7) {
    pieces.push({
      kind: PALLET_KINDS[out[i]!]!,
      center: [out[i + 1]!, out[i + 2]!, out[i + 3]!] as [number, number, number],
      half: [out[i + 4]!, out[i + 5]!, out[i + 6]!] as [number, number, number],
    })
  }
  return pieces
}

export function rustPalletCollider(length: number, width: number, height: number): {
  deckThickness: number
  blocks: { x: number; z: number; hx: number; hz: number }[]
  runners: { along: 'x' | 'z'; at: number; halfWidth: number; thickness: number }[]
} {
  const w = partGeometryWasm()
  const len = w.pg_pallet_collider(length, width, height)
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  let k = 0
  const deckThickness = out[k++]!
  const blockCount = out[k++]!
  const blocks = []
  for (let i = 0; i < blockCount; i++) {
    blocks.push({ x: out[k++]!, z: out[k++]!, hx: out[k++]!, hz: out[k++]! })
  }
  const runnerCount = out[k++]!
  const runners = []
  for (let i = 0; i < runnerCount; i++) {
    runners.push({
      along: (out[k++]! !== 0 ? 'x' : 'z') as 'x' | 'z',
      at: out[k++]!,
      halfWidth: out[k++]!,
      thickness: out[k++]!,
    })
  }
  return { deckThickness, blocks, runners }
}

export function rustPalletForkEntry(
  length: number,
  width: number,
  height: number,
  spread: number,
  bladeWidth: number,
  bladeThickness: number,
): { long: { fits: boolean; from: number; to: number }; short: { fits: boolean; from: number; to: number } } {
  const w = partGeometryWasm()
  const len = w.pg_pallet_fork_entry(length, width, height, spread, bladeWidth, bladeThickness)
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  return {
    long: { fits: out[0]! !== 0, from: out[1]!, to: out[2]! },
    short: { fits: out[3]! !== 0, from: out[4]!, to: out[5]! },
  }
}

export function rustFittingSpreads(
  length: number,
  width: number,
  face: 'long' | 'short',
  bladeWidth: number,
  bladeThickness: number,
): [number, number] | null {
  const w = partGeometryWasm()
  const len = w.pg_fitting_spreads(length, width, face === 'short' ? 1 : 0, bladeWidth, bladeThickness)
  if (len < 2) return null
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  return [out[0]!, out[1]!]
}

export function rustClipBox(
  half: readonly [number, number, number],
  pos: readonly [number, number, number],
  quat: readonly [number, number, number, number],
  regionMin: readonly [number, number, number],
  regionMax: readonly [number, number, number],
): { min: [number, number, number]; max: [number, number, number] } | null {
  const w = partGeometryWasm()
  const ptr = w.pg_input(16)
  const v = new Float64Array(w.memory.buffer, ptr, 16)
  v[0] = half[0]; v[1] = half[1]; v[2] = half[2]
  v[3] = pos[0]; v[4] = pos[1]; v[5] = pos[2]
  v[6] = quat[0]; v[7] = quat[1]; v[8] = quat[2]; v[9] = quat[3]
  v[10] = regionMin[0]; v[11] = regionMin[1]; v[12] = regionMin[2]
  v[13] = regionMax[0]; v[14] = regionMax[1]; v[15] = regionMax[2]
  const len = w.pg_clip_box()
  if (len < 6) return null
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  return { min: [out[0]!, out[1]!, out[2]!], max: [out[3]!, out[4]!, out[5]!] }
}

export interface RustLaneDeckInput {
  id: number
  pos: readonly [number, number, number]
  quat: readonly [number, number, number, number]
  half: readonly [number, number, number]
  level: boolean
  carrierId: number
}

export interface RustLaneSolidInput {
  id: number
  pos: readonly [number, number, number]
  quat: readonly [number, number, number, number]
  half: readonly [number, number, number]
  carrierId: number
}

export interface RustLanePortInput {
  at: readonly [number, number, number]
  out: readonly [number, number]
  width: number
}

export interface RustLaneSolidResult {
  solidId: number
  deckId: number
  surfaceY: number
  topY: number
  inset: number
  past?: number
  hang?: number
  free?: number
  wall?: boolean
}

export function rustLaneSolids(
  decks: readonly RustLaneDeckInput[],
  solids: readonly RustLaneSolidInput[],
  ports: readonly RustLanePortInput[],
  load?: { width: number; height: number },
): RustLaneSolidResult[] {
  if (!decks.length || !solids.length) return []
  const w = partGeometryWasm()
  const total = decks.length * 13 + solids.length * 12 + ports.length * 6
  const ptr = w.pg_input(total)
  const v = new Float64Array(w.memory.buffer, ptr, total)
  let o = 0
  for (const d of decks) {
    v[o++] = d.id
    v[o++] = d.pos[0]; v[o++] = d.pos[1]; v[o++] = d.pos[2]
    v[o++] = d.quat[0]; v[o++] = d.quat[1]; v[o++] = d.quat[2]; v[o++] = d.quat[3]
    v[o++] = d.half[0]; v[o++] = d.half[1]; v[o++] = d.half[2]
    v[o++] = d.level ? 1 : 0
    v[o++] = d.carrierId
  }
  for (const s of solids) {
    v[o++] = s.id
    v[o++] = s.pos[0]; v[o++] = s.pos[1]; v[o++] = s.pos[2]
    v[o++] = s.quat[0]; v[o++] = s.quat[1]; v[o++] = s.quat[2]; v[o++] = s.quat[3]
    v[o++] = s.half[0]; v[o++] = s.half[1]; v[o++] = s.half[2]
    v[o++] = s.carrierId
  }
  for (const p of ports) {
    v[o++] = p.at[0]; v[o++] = p.at[1]; v[o++] = p.at[2]
    v[o++] = p.out[0]; v[o++] = p.out[1]
    v[o++] = p.width
  }
  const len = w.pg_lane_solids(
    decks.length,
    solids.length,
    ports.length,
    load ? 1 : 0,
    load?.width ?? 0,
    load?.height ?? 0,
  )
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  const res: RustLaneSolidResult[] = []
  for (let i = 0; i < len; i += 9) {
    const flags = out[i + 8]!
    res.push({
      solidId: out[i]!,
      deckId: out[i + 1]!,
      surfaceY: out[i + 2]!,
      topY: out[i + 3]!,
      inset: out[i + 4]!,
      ...(flags & 1 ? { past: out[i + 5]! } : {}),
      ...(flags & 2 ? { hang: out[i + 6]! } : {}),
      ...(flags & 4 ? { free: out[i + 7]! } : {}),
      ...(flags & 8 ? { wall: true } : {}),
    })
  }
  return res
}

export function rustLegRests(
  decks: readonly { px: number; pz: number; yaw: number; hl: number; hw: number; top: number }[],
  legged: readonly { px: number; py: number; pz: number; yaw: number; stand: number; cx: number; cz: number; hx: number }[],
  floorY: number,
): Map<number, number[][]> {
  const map = new Map<number, number[][]>()
  if (!decks.length || !legged.length) return map
  const w = partGeometryWasm()
  const total = decks.length * 6 + legged.length * 8
  const ptr = w.pg_input(total)
  const v = new Float64Array(w.memory.buffer, ptr, total)
  let o = 0
  for (const d of decks) {
    v[o++] = d.px; v[o++] = d.pz; v[o++] = d.yaw
    v[o++] = d.hl; v[o++] = d.hw; v[o++] = d.top
  }
  for (const p of legged) {
    v[o++] = p.px; v[o++] = p.py; v[o++] = p.pz; v[o++] = p.yaw
    v[o++] = p.stand; v[o++] = p.cx; v[o++] = p.cz; v[o++] = p.hx
  }
  const len = w.pg_leg_rests(decks.length, legged.length, floorY)
  const out = new Float64Array(w.memory.buffer, w.pg_output(), len)
  let k = 0
  const count = out[k++]!
  for (let i = 0; i < count; i++) {
    const idx = out[k++]!
    const nRows = out[k++]!
    const rows: number[][] = []
    for (let j = 0; j < nRows; j++) {
      rows.push([out[k++]!, out[k++]!, out[k++]!])
    }
    map.set(idx, rows)
  }
  return map
}

export function rustHullHitsBox(pts: readonly { x: number; z: number }[], hx: number, hz: number): boolean {
  if (!pts.length) return false
  const w = partGeometryWasm()
  const ptr = w.pg_input(pts.length * 2)
  const v = new Float64Array(w.memory.buffer, ptr, pts.length * 2)
  for (let i = 0; i < pts.length; i++) {
    v[i * 2] = pts[i]!.x
    v[i * 2 + 1] = pts[i]!.z
  }
  return w.pg_hull_hits_box(hx, hz) !== 0
}
