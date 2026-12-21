import { base64ToBytes } from '../../core/parts/partAssets'
import type { Vec3 } from '../../core/rig/rigPose'
import { sceneMeshBytes } from './oipSceneMesh.generated'

interface Exports {
  memory: WebAssembly.Memory
  sm_u8_a(n: number): number
  sm_u8_b(n: number): number
  sm_u8_c(n: number): number
  sm_f32_a(n: number): number
  sm_f32_b(n: number): number
  sm_f32_c(n: number): number
  sm_f32_d(n: number): number
  sm_f32_e(n: number): number
  sm_f64_a(n: number): number
  sm_f64_b(n: number): number
  sm_u32_a(n: number): number
  sm_u32_b(n: number): number
  sm_u32_c(n: number): number
  sm_out_u8(): number
  sm_out_u8_len(): number
  sm_out_f32(): number
  sm_out_f32_len(): number
  sm_out_f64(): number
  sm_out_f64_len(): number
  sm_out_u32(): number
  sm_out_u32_len(): number
  sm_meta_f64(): number
  sm_pack_mesh(colorChannels: number): number
  sm_deform_mesh(): number
  sm_glb_accessor_f32(): number
  sm_glb_accessor_u32(): number
  sm_expand_topology(mode: number): number
  sm_trimmed_ends(): number
  sm_panel_coordinates(): void
  sm_roller_finish(minZ: number, maxZ: number): number
  sm_combine_meshes(): number
  sm_pattern_pixels(kind: number, angle: number, size: number): void
  sm_cargo_box_mesh(): void
  sm_pallet_mesh(length: number, width: number, height: number): void
  sm_tote_pieces(length: number, height: number, width: number): void
  sm_tote_mesh(length: number, height: number, width: number): void
  sm_rounded_box(): void
  sm_leg_pieces(): void
  sm_leg_stations(span: number, center: number): void
  sm_primitive(kind: number): void
  sm_profile_cube_uvs(axis: number): void
  sm_project_bank_uvs(minX: number, minY: number, spanX: number, spanY: number): void
  sm_fit_sphere(): void
  sm_convex_volume(): number
  sm_look(): void
  sm_projection(): void
  sm_sunlight(): void
  sm_ray_plane(): number
  sm_zoom_at(): void
  sm_ease_pose(): void
  sm_wall_auto_hide(lx: number, lz: number, hx: number, hz: number, wasHidden: number, ortho: number): number
  sm_robot_fk(): void
  sm_segment_box_distance(): number
  sm_beam_aim(): void
  sm_beam_transform(): void
  sm_arrow_along(): void
  sm_flow_flex_points(lift: number, sampleStep: number): void
  sm_flow_arc_points(innerRadius: number, width: number, sweepDeg: number, lift: number): void
  sm_ink_begin(left: number, top: number, width: number, height: number): void
  sm_ink_ptr(): number
  sm_ink_len(): number
  sm_ink_triangle(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, color: number): void
  sm_ink_quad(color: number, farColor: number): void
  sm_ink_line(ax: number, ay: number, bx: number, by: number, width: number, color: number): void
  sm_ink_arrow(color: number): void
  sm_ink_disc(cx: number, cy: number, radius: number, color: number, styleKind: number, rimColor: number, stroke: number): void
  sm_ink_segment(color: number): void
  sm_ink_circle(nearOnly: number, color: number): void
  sm_circle_segments(nearOnly: number): void
  sm_ink_ring_wedge(): void
  sm_line_parameter(): number
  sm_nearest_wall_point(): number
  sm_translate_delta(): number
  sm_transform_layout(): number
  sm_pair(x: number, y: number): number
  sm_oir2_begin(samples: number, shadow: number, resident: number): void
  sm_oir2_add_mesh(): number
  sm_oir2_add_draw(): void
  sm_oir2_finish(): number
  sm_rollers_new(): number
  sm_rollers_drop(id: number): void
  sm_rollers_revision(id: number): number
  sm_rollers_allocate(id: number): number
  sm_rollers_release(id: number, row: number): void
  sm_rollers_drive(id: number, row: number, speed: number, hasOffset: number, offset: number): void
  sm_rollers_reset(id: number, row: number): void
  sm_rollers_set_time(id: number, seconds: number): void
  sm_rollers_angle(id: number, row: number): number
  sm_rollers_get(id: number, row: number): number
  sm_rollers_snapshot(id: number): void
  sm_rollers_flush(id: number, rebuild: number): number
  sm_drag_translation(): number
  sm_gather_body_poses(rotate: number): void
  sm_node_motion_offset(isSlide: number): void
  sm_fabric_strip(): void
  sm_warehouse_tile_fit(): number
  sm_warehouse_dock_leaf(kind: number): void
  sm_warehouse_columns(height: number, size: number): void
  sm_leg_station_matrices(): void
  sm_distance_under_roof(): number
  sm_snap_orbit_angles(theta: number, phi: number, minPhi: number, maxPhi: number): number
  sm_grip_draw_box(color: number): void
  sm_robot_arc_points(): void
  sm_guard_wall_world_points(): void
  sm_pack_highlights(): void
  sm_cargo_carry_matrix(): void
}

let cached: Exports | undefined
function wasm(): Exports {
  if (!cached) {
    const bytes = base64ToBytes(sceneMeshBytes)! as Uint8Array<ArrayBuffer>
    cached = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports as unknown as Exports
  }
  return cached
}

function writeF32(w: Exports, fn: (n: number) => number, src: ArrayLike<number> | undefined) {
  if (!src?.length) { fn(0); return }
  const ptr = fn(src.length)
  const dst = new Float32Array(w.memory.buffer, ptr, src.length)
  if (src instanceof Float32Array) dst.set(src)
  else for (let i = 0; i < src.length; i++) dst[i] = src[i]!
}

function writeU32(w: Exports, fn: (n: number) => number, src: ArrayLike<number> | undefined) {
  if (!src?.length) { fn(0); return }
  const ptr = fn(src.length)
  const dst = new Uint32Array(w.memory.buffer, ptr, src.length)
  if (src instanceof Uint32Array) dst.set(src)
  else for (let i = 0; i < src.length; i++) dst[i] = src[i]!
}

function writeU8(w: Exports, fn: (n: number) => number, src: Uint8Array | undefined) {
  if (!src?.length) { fn(0); return }
  const ptr = fn(src.length)
  new Uint8Array(w.memory.buffer, ptr, src.length).set(src)
}

function writeF64(w: Exports, src: ArrayLike<number>, fn: (n: number) => number = w.sm_f64_a) {
  const ptr = fn(src.length)
  const dst = new Float64Array(w.memory.buffer, ptr, src.length)
  if (src instanceof Float64Array) dst.set(src)
  else for (let i = 0; i < src.length; i++) dst[i] = src[i]!
}

export function rustPackMesh(
  positions: ArrayLike<number>,
  indices: Uint32Array,
  normals?: ArrayLike<number>,
  uvs?: ArrayLike<number>,
  lightUvs?: ArrayLike<number>,
  colors?: ArrayLike<number>,
): { vertices: Float32Array; min: Vec3; max: Vec3 } {
  const w = wasm()
  const n = positions.length / 3
  const channels = colors && n ? Math.round(colors.length / n) : 0
  writeF32(w, w.sm_f32_a, positions)
  writeU32(w, w.sm_u32_a, indices)
  writeF32(w, w.sm_f32_b, normals)
  writeF32(w, w.sm_f32_c, uvs)
  writeF32(w, w.sm_f32_d, lightUvs)
  writeF32(w, w.sm_f32_e, colors)
  const err = w.sm_pack_mesh(channels)
  if (err === 1) throw Error('A mesh needs XYZ positions')
  if (err === 2) throw Error('Invalid triangle indices')
  if (err === 3) throw Error('Non-finite mesh positions')
  const vertices = new Float32Array(w.memory.buffer, w.sm_out_f32(), w.sm_out_f32_len()).slice()
  const meta = new Float64Array(w.memory.buffer, w.sm_meta_f64(), 6)
  return { vertices, min: [meta[0]!, meta[1]!, meta[2]!], max: [meta[3]!, meta[4]!, meta[5]!] }
}

export function rustDeformMesh(
  vertices: Float32Array,
  indices: Uint32Array,
  positions: Float32Array,
): { moved: boolean; min?: Vec3; max?: Vec3; sphere?: [number, number, number, number] } {
  const w = wasm()
  const vPtr = w.sm_f32_a(vertices.length)
  new Float32Array(w.memory.buffer, vPtr, vertices.length).set(vertices)
  writeU32(w, w.sm_u32_a, indices)
  writeF32(w, w.sm_f32_b, positions)
  const status = w.sm_deform_mesh()
  if (status === 0) return { moved: false }
  if (status === 1) {
    vertices.set(new Float32Array(w.memory.buffer, w.sm_f32_a(vertices.length), vertices.length))
    const meta = new Float64Array(w.memory.buffer, w.sm_meta_f64(), 10)
    return {
      moved: true,
      min: [meta[0]!, meta[1]!, meta[2]!],
      max: [meta[3]!, meta[4]!, meta[5]!],
      sphere: [meta[6]!, meta[7]!, meta[8]!, meta[9]!],
    }
  }
  if (status === 2) throw Error('Changed vertex count')
  if (status === 3) throw Error('Invalid triangle indices')
  throw Error('Non-finite mesh positions')
}

export function rustGlbAccessorF32(params: {
  base?: Uint8Array
  baseOffset: number
  baseStride: number
  count: number
  channels: number
  componentType: number
  normalized: boolean
  sparseIndices?: Uint8Array
  sparseIdxOffset?: number
  sparseIdxType?: number
  sparseValues?: Uint8Array
  sparseValOffset?: number
  sparseValStride?: number
  sparseCount?: number
  uvTransform?: [number, number, number, number, number]
}): Float32Array {
  const w = wasm()
  writeU8(w, w.sm_u8_a, params.base)
  writeU8(w, w.sm_u8_b, params.sparseIndices)
  writeU8(w, w.sm_u8_c, params.sparseValues)
  writeU32(w, w.sm_u32_a, [
    params.baseOffset,
    params.baseStride,
    params.base ? 1 : 0,
    params.count,
    params.channels,
    params.componentType,
    params.normalized ? 1 : 0,
    params.sparseIdxOffset ?? 0,
    params.sparseIdxType ?? 0,
    params.sparseValOffset ?? 0,
    params.sparseValStride ?? 0,
    params.sparseCount ?? 0,
    params.uvTransform ? 1 : 0,
  ])
  if (params.uvTransform) writeF64(w, params.uvTransform)
  const err = w.sm_glb_accessor_f32()
  if (err === 2) throw Error('glTF sparse index out of range')
  if (err !== 0) throw Error('Invalid glTF accessor layout')
  return new Float32Array(w.memory.buffer, w.sm_out_f32(), w.sm_out_f32_len()).slice()
}

export function rustGlbAccessorU32(params: {
  base?: Uint8Array
  baseOffset: number
  baseStride: number
  count: number
  componentType: number
  sparseIndices?: Uint8Array
  sparseIdxOffset?: number
  sparseIdxType?: number
  sparseValues?: Uint8Array
  sparseValOffset?: number
  sparseValStride?: number
  sparseCount?: number
  mode: number
}): Uint32Array {
  const w = wasm()
  writeU8(w, w.sm_u8_a, params.base)
  writeU8(w, w.sm_u8_b, params.sparseIndices)
  writeU8(w, w.sm_u8_c, params.sparseValues)
  writeU32(w, w.sm_u32_a, [
    params.baseOffset,
    params.baseStride,
    params.base ? 1 : 0,
    params.count,
    params.componentType,
    params.sparseIdxOffset ?? 0,
    params.sparseIdxType ?? 0,
    params.sparseValOffset ?? 0,
    params.sparseValStride ?? 0,
    params.sparseCount ?? 0,
    params.mode,
  ])
  const err = w.sm_glb_accessor_u32()
  if (err === 2) throw Error('glTF sparse index out of range')
  if (err === 3) throw Error('Expected triangular glTF mesh')
  if (err !== 0) throw Error('Invalid glTF accessor layout')
  return new Uint32Array(w.memory.buffer, w.sm_out_u32(), w.sm_out_u32_len()).slice()
}

export function rustExpandTopology(indices: Uint32Array, mode: number): Uint32Array {
  const w = wasm()
  writeU32(w, w.sm_u32_a, indices)
  const err = w.sm_expand_topology(mode)
  if (err !== 0) throw Error('Expected triangular glTF mesh')
  return new Uint32Array(w.memory.buffer, w.sm_out_u32(), w.sm_out_u32_len()).slice()
}

export function rustTrimmedEnds(
  vertices: Float32Array,
  indices: Uint32Array,
  local: readonly number[],
  x0: number,
  x1: number,
): [Uint32Array, Uint32Array, Uint32Array] | null {
  const w = wasm()
  writeF32(w, w.sm_f32_a, vertices)
  writeU32(w, w.sm_u32_a, indices)
  const f64 = new Float64Array(18)
  for (let i = 0; i < 16; i++) f64[i] = local[i]!
  f64[16] = x0
  f64[17] = x1
  writeF64(w, f64)
  if (!w.sm_trimmed_ends()) return null
  const flat = new Uint32Array(w.memory.buffer, w.sm_out_u32(), w.sm_out_u32_len())
  let at = 0
  const out: Uint32Array[] = []
  for (let m = 0; m < 3; m++) {
    const len = flat[at++]!
    out.push(flat.subarray(at, at + len).slice())
    at += len
  }
  return out as [Uint32Array, Uint32Array, Uint32Array]
}

export function rustPanelCoordinates(vertices: Float32Array, local: readonly number[], trim: number): Float32Array {
  const w = wasm()
  writeF32(w, w.sm_f32_a, vertices)
  const f64 = new Float64Array(17)
  for (let i = 0; i < 16; i++) f64[i] = local[i]!
  f64[16] = trim
  writeF64(w, f64)
  w.sm_panel_coordinates()
  return new Float32Array(w.memory.buffer, w.sm_f32_a(vertices.length), vertices.length).slice()
}

export function rustRollerFinish(vertices: Float32Array, minZ: number, maxZ: number): Float32Array | null {
  const w = wasm()
  writeF32(w, w.sm_f32_a, vertices)
  if (!w.sm_roller_finish(minZ, maxZ)) return null
  return new Float32Array(w.memory.buffer, w.sm_f32_a(vertices.length), vertices.length).slice()
}

export function rustCombineMeshes(
  pieces: readonly { vertices: Float32Array; indices: Uint32Array; local: readonly number[] }[],
): { vertices: Float32Array; indices: Uint32Array; min: Vec3; max: Vec3 } {
  const w = wasm()
  let totalV = 0, totalI = 0
  for (const p of pieces) { totalV += p.vertices.length; totalI += p.indices.length }
  const vPtr = w.sm_f32_a(totalV)
  const iPtr = w.sm_u32_a(totalI)
  const mPtr = w.sm_u32_b(pieces.length * 2)
  const tPtr = w.sm_f64_a(pieces.length * 16)
  // Resolve all views after all input allocations so memory growth cannot detach an earlier view.
  const buf = w.memory.buffer
  const vDst = new Float32Array(buf, vPtr, totalV)
  const iDst = new Uint32Array(buf, iPtr, totalI)
  const mDst = new Uint32Array(buf, mPtr, pieces.length * 2)
  const tDst = new Float64Array(buf, tPtr, pieces.length * 16)
  let vo = 0, io = 0
  for (let k = 0; k < pieces.length; k++) {
    const p = pieces[k]!
    vDst.set(p.vertices, vo)
    iDst.set(p.indices, io)
    mDst[2 * k] = p.vertices.length
    mDst[2 * k + 1] = p.indices.length
    for (let j = 0; j < 16; j++) tDst[16 * k + j] = p.local[j]!
    vo += p.vertices.length
    io += p.indices.length
  }
  const err = w.sm_combine_meshes()
  if (err !== 0) throw Error('Invalid combined mesh')
  const vertices = new Float32Array(w.memory.buffer, w.sm_out_f32(), w.sm_out_f32_len()).slice()
  const indices = new Uint32Array(w.memory.buffer, w.sm_out_u32(), w.sm_out_u32_len()).slice()
  const meta = new Float64Array(w.memory.buffer, w.sm_meta_f64(), 6)
  return { vertices, indices, min: [meta[0]!, meta[1]!, meta[2]!], max: [meta[3]!, meta[4]!, meta[5]!] }
}

export function rustPatternPixels(
  kind: 'stripes' | 'checker',
  angle: number,
  ratio: number,
  c0: readonly number[],
  c1: readonly number[],
  size: number,
): Uint8Array {
  const w = wasm()
  writeF64(w, [ratio, c0[0]!, c0[1]!, c0[2]!, c1[0]!, c1[1]!, c1[2]!])
  w.sm_pattern_pixels(kind === 'checker' ? 1 : 0, angle, size)
  return new Uint8Array(w.memory.buffer, w.sm_out_u8(), w.sm_out_u8_len()).slice()
}

function readRawMesh(w: Exports, withPieces = false) {
  const meta = new Float64Array(w.memory.buffer, w.sm_meta_f64(), 3)
  const pLen = meta[0]!, nLen = meta[1]!, uLen = meta[2]!
  const f32 = new Float32Array(w.memory.buffer, w.sm_out_f32(), w.sm_out_f32_len())
  const positions = f32.subarray(0, pLen).slice()
  const normals = f32.subarray(pLen, pLen + nLen).slice()
  const uvs = f32.subarray(pLen + nLen, pLen + nLen + uLen).slice()
  const idx32 = new Uint32Array(w.memory.buffer, w.sm_out_u32(), w.sm_out_u32_len())
  const indices = new Uint16Array(idx32.length)
  for (let i = 0; i < idx32.length; i++) indices[i] = idx32[i]!
  const piece = withPieces ? new Uint8Array(w.memory.buffer, w.sm_out_u8(), w.sm_out_u8_len()).slice() : undefined
  return { positions, normals, uvs, indices, piece }
}

export function rustCargoBoxMesh() {
  const w = wasm()
  w.sm_cargo_box_mesh()
  const { positions, normals, uvs, indices } = readRawMesh(w)
  return { positions, normals, uvs, indices }
}

export function rustPalletMesh(length: number, width: number, height: number) {
  const w = wasm()
  w.sm_pallet_mesh(length, width, height)
  const { positions, normals, uvs, indices, piece } = readRawMesh(w, true)
  return { positions, normals, uvs, indices, piece: piece! }
}

export function rustTotePieces(length: number, height: number, width: number): { center: [number, number, number]; half: [number, number, number] }[] {
  const w = wasm()
  w.sm_tote_pieces(length, height, width)
  const flat = new Float64Array(w.memory.buffer, w.sm_out_f64(), w.sm_out_f64_len())
  const out: { center: [number, number, number]; half: [number, number, number] }[] = []
  for (let i = 0; i < flat.length; i += 6) {
    out.push({ center: [flat[i]!, flat[i + 1]!, flat[i + 2]!], half: [flat[i + 3]!, flat[i + 4]!, flat[i + 5]!] })
  }
  return out
}

export function rustToteMesh(length: number, height: number, width: number) {
  const w = wasm()
  w.sm_tote_mesh(length, height, width)
  const { positions, normals, uvs, indices } = readRawMesh(w)
  return { positions, normals, uvs, indices }
}

export function rustRoundedBox(
  center: readonly [number, number, number],
  half: readonly [number, number, number],
  radius: number,
  steps: number,
  rects: readonly (readonly [number, number, number, number] | readonly [number, number, number, number, 'rotated'])[],
) {
  const w = wasm()
  const data = new Float64Array(38)
  data[0] = center[0]; data[1] = center[1]; data[2] = center[2]
  data[3] = half[0]; data[4] = half[1]; data[5] = half[2]
  data[6] = radius; data[7] = steps
  for (let i = 0; i < 6; i++) {
    const r = rects[i]!
    const o = 8 + i * 5
    data[o] = r[0]; data[o + 1] = r[1]; data[o + 2] = r[2]; data[o + 3] = r[3]
    data[o + 4] = r[4] === 'rotated' ? 1 : 0
  }
  writeF64(w, data)
  w.sm_rounded_box()
  const meta = new Float64Array(w.memory.buffer, w.sm_meta_f64(), 3)
  const pLen = meta[0]!, nLen = meta[1]!, uLen = meta[2]!
  const f32 = new Float32Array(w.memory.buffer, w.sm_out_f32(), w.sm_out_f32_len())
  return {
    positions: f32.subarray(0, pLen).slice(),
    normals: f32.subarray(pLen, pLen + nLen).slice(),
    uvs: f32.subarray(pLen + nLen, pLen + nLen + uLen).slice(),
    indices: new Uint32Array(w.memory.buffer, w.sm_out_u32(), w.sm_out_u32_len()).slice(),
  }
}

export function rustLegPieces(
  width: number,
  height: number,
  dir: number,
  frameDepth: number | undefined,
  room: number,
  slope: number,
): { boxes: { px: number; py: number; pz: number; sx: number; sy: number; sz: number; rz?: number; side?: number; up?: boolean }[]; bolts: { px: number; py: number; pz: number; sx: number; sy: number; sz: number; rz?: number; side?: number; up?: boolean }[] } {
  const w = wasm()
  writeF64(w, [width, height, dir, typeof frameDepth === 'number' ? 1 : 0, frameDepth ?? 0, room, slope])
  w.sm_leg_pieces()
  const meta = new Float64Array(w.memory.buffer, w.sm_meta_f64(), 2)
  const boxCount = meta[0]!, boltCount = meta[1]!
  const flat = new Float64Array(w.memory.buffer, w.sm_out_f64(), w.sm_out_f64_len())
  const read = (i: number) => {
    const o = i * 10
    const rz = flat[o + 6]!, side = flat[o + 7]!, up = flat[o + 9]!
    return {
      px: flat[o]!, py: flat[o + 1]!, pz: flat[o + 2]!,
      sx: flat[o + 3]!, sy: flat[o + 4]!, sz: flat[o + 5]!,
      ...(Number.isNaN(rz) ? {} : { rz }),
      ...(side ? { side } : {}),
      ...(up ? { up: true } : {}),
    }
  }
  const boxes = Array.from({ length: boxCount }, (_, i) => read(i))
  const bolts = Array.from({ length: boltCount }, (_, i) => read(boxCount + i))
  return { boxes, bolts }
}

export function rustLegStations(span: number, center: number): number[] {
  const w = wasm()
  w.sm_leg_stations(span, center)
  return Array.from(new Float64Array(w.memory.buffer, w.sm_out_f64(), w.sm_out_f64_len()))
}

export function rustPrimitive(kind: 0 | 1 | 2 | 3 | 4, args?: readonly number[]) {
  const w = wasm()
  if (args) writeF64(w, args)
  w.sm_primitive(kind)
  const vertices = new Float32Array(w.memory.buffer, w.sm_out_f32(), w.sm_out_f32_len()).slice()
  const indices = new Uint32Array(w.memory.buffer, w.sm_out_u32(), w.sm_out_u32_len()).slice()
  const meta = new Float64Array(w.memory.buffer, w.sm_meta_f64(), 6)
  return { vertices, indices, min: [meta[0]!, meta[1]!, meta[2]!] as Vec3, max: [meta[3]!, meta[4]!, meta[5]!] as Vec3 }
}

export function rustProfileCubeUvs(vertices: Float32Array, axis: number): Float32Array {
  const w = wasm()
  writeF32(w, w.sm_f32_a, vertices)
  w.sm_profile_cube_uvs(axis)
  return new Float32Array(w.memory.buffer, w.sm_f32_a(vertices.length), vertices.length).slice()
}

export function rustProjectBankUvs(vertices: Float32Array, minX: number, minY: number, spanX: number, spanY: number): Float32Array {
  const w = wasm()
  writeF32(w, w.sm_f32_a, vertices)
  w.sm_project_bank_uvs(minX, minY, spanX, spanY)
  return new Float32Array(w.memory.buffer, w.sm_f32_a(vertices.length), vertices.length).slice()
}

export function rustFitSphere(vertices: Float32Array, min: Vec3, max: Vec3): [number, number, number, number] {
  const w = wasm()
  writeF32(w, w.sm_f32_a, vertices)
  writeF64(w, [min[0], min[1], min[2], max[0], max[1], max[2]])
  w.sm_fit_sphere()
  const meta = new Float64Array(w.memory.buffer, w.sm_meta_f64(), 4)
  return [meta[0]!, meta[1]!, meta[2]!, meta[3]!]
}

export function rustConvexVolume(points: readonly Vec3[]):
  | { kind: 'empty' }
  | { kind: 'box'; local: number[] }
  | { kind: 'mesh'; vertices: Float32Array; indices: Uint32Array; min: Vec3; max: Vec3 } {
  const w = wasm()
  const flat = new Float64Array(points.length * 3)
  for (let i = 0; i < points.length; i++) {
    flat[3 * i] = points[i]![0]
    flat[3 * i + 1] = points[i]![1]
    flat[3 * i + 2] = points[i]![2]
  }
  writeF64(w, flat)
  const kind = w.sm_convex_volume()
  if (kind === 1) {
    return { kind: 'box', local: Array.from(new Float64Array(w.memory.buffer, w.sm_out_f64(), 16)) }
  }
  if (kind === 2) {
    const vertices = new Float32Array(w.memory.buffer, w.sm_out_f32(), w.sm_out_f32_len()).slice()
    const indices = new Uint32Array(w.memory.buffer, w.sm_out_u32(), w.sm_out_u32_len()).slice()
    const meta = new Float64Array(w.memory.buffer, w.sm_meta_f64(), 6)
    return { kind: 'mesh', vertices, indices, min: [meta[0]!, meta[1]!, meta[2]!], max: [meta[3]!, meta[4]!, meta[5]!] }
  }
  return { kind: 'empty' }
}

export interface CamBasisInput {
  eye: Vec3
  right: Vec3
  up: Vec3
  forward: Vec3
  rect: { left: number; top: number; width: number; height: number }
  tan: number
  distance: number
  near: number
  ortho: boolean
}

function packCam(dst: Float64Array, off: number, c: CamBasisInput) {
  dst[off] = c.eye[0]; dst[off + 1] = c.eye[1]; dst[off + 2] = c.eye[2]
  dst[off + 3] = c.right[0]; dst[off + 4] = c.right[1]; dst[off + 5] = c.right[2]
  dst[off + 6] = c.up[0]; dst[off + 7] = c.up[1]; dst[off + 8] = c.up[2]
  dst[off + 9] = c.forward[0]; dst[off + 10] = c.forward[1]; dst[off + 11] = c.forward[2]
  dst[off + 12] = c.rect.left; dst[off + 13] = c.rect.top
  dst[off + 14] = c.rect.width; dst[off + 15] = c.rect.height
  dst[off + 16] = c.tan; dst[off + 17] = c.distance
  dst[off + 18] = c.near; dst[off + 19] = c.ortho ? 1 : 0
}

export function rustLook(eye: Vec3, target: Vec3, vertical: Vec3) {
  const w = wasm()
  writeF64(w, [eye[0], eye[1], eye[2], target[0], target[1], target[2], vertical[0], vertical[1], vertical[2]])
  w.sm_look()
  const out = new Float64Array(w.memory.buffer, w.sm_out_f64(), 25)
  return {
    forward: [out[0]!, out[1]!, out[2]!] as Vec3,
    right: [out[3]!, out[4]!, out[5]!] as Vec3,
    up: [out[6]!, out[7]!, out[8]!] as Vec3,
    view: Array.from(out.subarray(9, 25)),
  }
}

export function rustProjection(
  eye: Vec3,
  target: Vec3,
  vertical: Vec3,
  ortho: boolean,
  width: number,
  height: number,
  fov: number,
  near: number | undefined,
  far: number,
) {
  const w = wasm()
  writeF64(w, [
    eye[0], eye[1], eye[2], target[0], target[1], target[2], vertical[0], vertical[1], vertical[2],
    ortho ? 1 : 0, width, height, fov, near !== undefined ? 1 : 0, near ?? 0, far,
  ])
  w.sm_projection()
  const out = new Float64Array(w.memory.buffer, w.sm_out_f64(), 28)
  const matrix = new Float32Array(16)
  for (let i = 0; i < 16; i++) matrix[i] = out[12 + i]!
  return {
    right: [out[0]!, out[1]!, out[2]!] as Vec3,
    up: [out[3]!, out[4]!, out[5]!] as Vec3,
    forward: [out[6]!, out[7]!, out[8]!] as Vec3,
    distance: out[9]!,
    near: out[10]!,
    tan: out[11]!,
    matrix,
  }
}

export function rustSunlight(center: Vec3, radius: number): Float32Array {
  const w = wasm()
  writeF64(w, [center[0], center[1], center[2], radius])
  w.sm_sunlight()
  const out = new Float64Array(w.memory.buffer, w.sm_out_f64(), 16)
  const matrix = new Float32Array(16)
  for (let i = 0; i < 16; i++) matrix[i] = out[i]!
  return matrix
}

export function rustRayPlane(origin: Vec3, direction: Vec3, point: Vec3, normal: Vec3, allowBehind: boolean): Vec3 | null {
  const w = wasm()
  writeF64(w, [
    origin[0], origin[1], origin[2], direction[0], direction[1], direction[2],
    point[0], point[1], point[2], normal[0], normal[1], normal[2], allowBehind ? 1 : 0,
  ])
  if (!w.sm_ray_plane()) return null
  const m = new Float64Array(w.memory.buffer, w.sm_meta_f64(), 3)
  return [m[0]!, m[1]!, m[2]!]
}

export function rustZoomAt(
  eye: Vec3,
  target: Vec3,
  pivot: Vec3,
  logScale: number,
  ortho: boolean,
  maxDistance: number,
  floorY: number | undefined,
): { eye: Vec3; target: Vec3; applied: number } {
  const w = wasm()
  writeF64(w, [
    eye[0], eye[1], eye[2], target[0], target[1], target[2], pivot[0], pivot[1], pivot[2],
    logScale, ortho ? 1 : 0, maxDistance, floorY !== undefined ? 1 : 0, floorY ?? 0,
  ])
  w.sm_zoom_at()
  const m = new Float64Array(w.memory.buffer, w.sm_meta_f64(), 7)
  return { eye: [m[0]!, m[1]!, m[2]!], target: [m[3]!, m[4]!, m[5]!], applied: m[6]! }
}

export function rustEasePose(
  fromForward: Vec3,
  fromTarget: Vec3,
  fromDistance: number,
  toForward: Vec3,
  toTarget: Vec3,
  toDistance: number,
  t: number,
): { eye: Vec3; target: Vec3 } {
  const w = wasm()
  writeF64(w, [
    fromForward[0], fromForward[1], fromForward[2], fromTarget[0], fromTarget[1], fromTarget[2], fromDistance,
    toForward[0], toForward[1], toForward[2], toTarget[0], toTarget[1], toTarget[2], toDistance, t,
  ])
  w.sm_ease_pose()
  const m = new Float64Array(w.memory.buffer, w.sm_meta_f64(), 6)
  return { eye: [m[0]!, m[1]!, m[2]!], target: [m[3]!, m[4]!, m[5]!] }
}

export function rustWallAutoHide(lx: number, lz: number, hx: number, hz: number, wasHidden: boolean, ortho: boolean): number {
  return wasm().sm_wall_auto_hide(lx, lz, hx, hz, wasHidden ? 1 : 0, ortho ? 1 : 0)
}

export function rustRobotFk(
  angles: readonly number[],
  position: readonly [number, number, number],
  rotationYRad: number,
  scale: number,
): { gripper: Vec3; approach: Vec3; plateAxis: Vec3; chain: Vec3[] } {
  const w = wasm()
  writeF64(w, [
    angles[0] ?? 0, angles[1] ?? 0, angles[2] ?? 0, angles[3] ?? 0, angles[4] ?? 0, angles[5] ?? 0,
    position[0], position[1], position[2], rotationYRad, scale,
  ])
  w.sm_robot_fk()
  const out = new Float64Array(w.memory.buffer, w.sm_out_f64(), 36)
  const chain: Vec3[] = []
  for (let i = 0; i < 9; i++) {
    const o = 9 + i * 3
    chain.push([out[o]!, out[o + 1]!, out[o + 2]!])
  }
  return {
    gripper: [out[0]!, out[1]!, out[2]!],
    approach: [out[3]!, out[4]!, out[5]!],
    plateAxis: [out[6]!, out[7]!, out[8]!],
    chain,
  }
}

export function rustSegmentBoxDistance(a: Vec3, b: Vec3, min: Vec3, max: Vec3, samples: number): number {
  const w = wasm()
  writeF64(w, [a[0], a[1], a[2], b[0], b[1], b[2], min[0], min[1], min[2], max[0], max[1], max[2], samples])
  return w.sm_segment_box_distance()
}

export function rustBeamAim(world: readonly number[], axis: Vec3, offset: Vec3): { start: Vec3; dir: Vec3 } {
  const w = wasm()
  const data = new Float64Array(22)
  for (let i = 0; i < 16; i++) data[i] = world[i]!
  data[16] = axis[0]; data[17] = axis[1]; data[18] = axis[2]
  data[19] = offset[0]; data[20] = offset[1]; data[21] = offset[2]
  writeF64(w, data)
  w.sm_beam_aim()
  const m = new Float64Array(w.memory.buffer, w.sm_meta_f64(), 6)
  return { start: [m[0]!, m[1]!, m[2]!], dir: [m[3]!, m[4]!, m[5]!] }
}

export function rustBeamTransform(start: Vec3, dir: Vec3, length: number, radius: number): number[] {
  const w = wasm()
  writeF64(w, [start[0], start[1], start[2], dir[0], dir[1], dir[2], length, radius])
  w.sm_beam_transform()
  return Array.from(new Float64Array(w.memory.buffer, w.sm_out_f64(), 16))
}

export function rustArrowAlong(a: Vec3, b: Vec3, cone: boolean, shaftR: number, headR: number, headH: number): number[] {
  const w = wasm()
  writeF64(w, [a[0], a[1], a[2], b[0], b[1], b[2], cone ? 1 : 0, shaftR, headR, headH])
  w.sm_arrow_along()
  return Array.from(new Float64Array(w.memory.buffer, w.sm_out_f64(), 16))
}

export function rustFlowFlexPoints(stations: readonly (readonly [number, number])[], lift: number, step: number): Vec3[] | null {
  const w = wasm()
  const flat = new Float64Array(stations.length * 2)
  for (let i = 0; i < stations.length; i++) {
    flat[2 * i] = stations[i]![0]
    flat[2 * i + 1] = stations[i]![1]
  }
  writeF64(w, flat)
  w.sm_flow_flex_points(lift, step)
  const len = w.sm_out_f64_len()
  if (!len) return null
  const out = new Float64Array(w.memory.buffer, w.sm_out_f64(), len)
  const pts: Vec3[] = []
  for (let i = 0; i < len; i += 3) pts.push([out[i]!, out[i + 1]!, out[i + 2]!])
  return pts
}

export function rustFlowArcPoints(innerRadius: number, width: number, sweepDeg: number, lift: number): Vec3[] | null {
  const w = wasm()
  w.sm_flow_arc_points(innerRadius, width, sweepDeg, lift)
  const len = w.sm_out_f64_len()
  if (!len) return null
  const out = new Float64Array(w.memory.buffer, w.sm_out_f64(), len)
  const pts: Vec3[] = []
  for (let i = 0; i < len; i += 3) pts.push([out[i]!, out[i + 1]!, out[i + 2]!])
  return pts
}

export function rustInkBegin(left: number, top: number, width: number, height: number) {
  wasm().sm_ink_begin(left, top, width, height)
}

export function rustInkWords(): Uint32Array {
  const w = wasm()
  return new Uint32Array(w.memory.buffer, w.sm_ink_ptr(), w.sm_ink_len()).slice()
}

export function rustInkTriangle(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, color: number) {
  wasm().sm_ink_triangle(ax, ay, bx, by, cx, cy, color >>> 0)
}

export function rustInkQuad(
  ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number, color: number, farColor: number,
) {
  const w = wasm()
  writeF64(w, [ax, ay, bx, by, cx, cy, dx, dy])
  w.sm_ink_quad(color >>> 0, farColor >>> 0)
}

export function rustInkLine(ax: number, ay: number, bx: number, by: number, width: number, color: number) {
  wasm().sm_ink_line(ax, ay, bx, by, width, color >>> 0)
}

export function rustInkArrow(
  ax: number, ay: number, tipX: number, tipY: number, baseX: number, baseY: number, width: number, headRadius: number, facing: number, color: number,
) {
  const w = wasm()
  writeF64(w, [ax, ay, tipX, tipY, baseX, baseY, width, headRadius, facing])
  w.sm_ink_arrow(color >>> 0)
}

export function rustInkDisc(cx: number, cy: number, radius: number, color: number, styleKind: number, rimColor: number, stroke: number) {
  wasm().sm_ink_disc(cx, cy, radius, color >>> 0, styleKind, rimColor >>> 0, stroke)
}

export function rustInkSegment(cam: CamBasisInput, a: Vec3, b: Vec3, width: number, color: number) {
  const w = wasm()
  const buf = new Float64Array(27)
  packCam(buf, 0, cam)
  buf[20] = a[0]; buf[21] = a[1]; buf[22] = a[2]
  buf[23] = b[0]; buf[24] = b[1]; buf[25] = b[2]
  buf[26] = width
  writeF64(w, buf)
  w.sm_ink_segment(color >>> 0)
}

export function rustInkCircle(cam: CamBasisInput, center: Vec3, axis: Vec3, radius: number, nearOnly: boolean, width: number, color: number) {
  const w = wasm()
  const buf = new Float64Array(28)
  packCam(buf, 0, cam)
  buf[20] = center[0]; buf[21] = center[1]; buf[22] = center[2]
  buf[23] = axis[0]; buf[24] = axis[1]; buf[25] = axis[2]
  buf[26] = radius; buf[27] = width
  writeF64(w, buf)
  w.sm_ink_circle(nearOnly ? 1 : 0, color >>> 0)
}

export function rustCircleSegments(cam: CamBasisInput, center: Vec3, axis: Vec3, radius: number, nearOnly: boolean): Float64Array {
  const w = wasm()
  const buf = new Float64Array(27)
  packCam(buf, 0, cam)
  buf[20] = center[0]; buf[21] = center[1]; buf[22] = center[2]
  buf[23] = axis[0]; buf[24] = axis[1]; buf[25] = axis[2]
  buf[26] = radius
  writeF64(w, buf)
  w.sm_circle_segments(nearOnly ? 1 : 0)
  return new Float64Array(w.memory.buffer, w.sm_out_f64(), w.sm_out_f64_len()).slice()
}

export function rustInkRingWedge(
  cam: CamBasisInput, center: Vec3, axis: Vec3, start: Vec3, scale: number, displayed: number, cursor?: Vec3,
) {
  const w = wasm()
  const buf = new Float64Array(35)
  packCam(buf, 0, cam)
  buf[20] = center[0]; buf[21] = center[1]; buf[22] = center[2]
  buf[23] = axis[0]; buf[24] = axis[1]; buf[25] = axis[2]
  buf[26] = start[0]; buf[27] = start[1]; buf[28] = start[2]
  buf[29] = scale; buf[30] = displayed
  buf[31] = cursor ? 1 : 0
  if (cursor) { buf[32] = cursor[0]; buf[33] = cursor[1]; buf[34] = cursor[2] }
  writeF64(w, buf)
  w.sm_ink_ring_wedge()
}

export function rustLineParameter(origin: Vec3, axis: Vec3, rayOrigin: Vec3, rayDir: Vec3): number | null {
  const w = wasm()
  writeF64(w, [
    origin[0], origin[1], origin[2], axis[0], axis[1], axis[2],
    rayOrigin[0], rayOrigin[1], rayOrigin[2], rayDir[0], rayDir[1], rayDir[2],
  ])
  if (!w.sm_line_parameter()) return null
  return new Float64Array(w.memory.buffer, w.sm_meta_f64(), 1)[0]!
}

export function rustNearestWallPoint(
  cam: CamBasisInput, wallS: readonly number[], wallP: readonly Vec3[], x: number, y: number,
): { px: number; s: number } | null {
  const w = wasm()
  const n = wallS.length
  const buf = new Float64Array(22 + 4 * n)
  packCam(buf, 0, cam)
  buf[20] = x; buf[21] = y
  for (let i = 0; i < n; i++) buf[22 + i] = wallS[i]!
  for (let i = 0; i < n; i++) {
    const p = wallP[i]!
    const o = 22 + n + 3 * i
    buf[o] = p[0]; buf[o + 1] = p[1]; buf[o + 2] = p[2]
  }
  writeF64(w, buf)
  writeU32(w, w.sm_u32_a, [n])
  if (!w.sm_nearest_wall_point()) return null
  const m = new Float64Array(w.memory.buffer, w.sm_meta_f64(), 2)
  return { px: m[0]!, s: m[1]! }
}

export function rustTranslateDelta(
  pressOrigin: Vec3,
  pressDir: Vec3,
  curOrigin: Vec3,
  curDir: Vec3,
  center: Vec3,
  frame: readonly [Vec3, Vec3, Vec3],
  sight: Vec3,
  forward: Vec3,
  ortho: boolean,
  handleId: number,
  lockMask: number,
  snapTranslate: number,
): Vec3 | null {
  const w = wasm()
  writeF64(w, [
    pressOrigin[0], pressOrigin[1], pressOrigin[2], pressDir[0], pressDir[1], pressDir[2],
    curOrigin[0], curOrigin[1], curOrigin[2], curDir[0], curDir[1], curDir[2],
    center[0], center[1], center[2],
    frame[0][0], frame[0][1], frame[0][2], frame[1][0], frame[1][1], frame[1][2], frame[2][0], frame[2][1], frame[2][2],
    sight[0], sight[1], sight[2], forward[0], forward[1], forward[2], snapTranslate,
  ])
  writeU32(w, w.sm_u32_a, [ortho ? 1 : 0, handleId, lockMask])
  if (!w.sm_translate_delta()) return null
  const m = new Float64Array(w.memory.buffer, w.sm_meta_f64(), 3)
  return [m[0]!, m[1]!, m[2]!]
}

export function rustTransformLayout(
  cam: CamBasisInput,
  center: Vec3,
  frame: readonly [Vec3, Vec3, Vec3],
  quadrant: Vec3,
  mode: number,
  lockMoveMask: number,
  flags: number,
  activeId: number,
  pointer?: { x: number; y: number },
): number {
  const w = wasm()
  const buf = new Float64Array(37)
  packCam(buf, 0, cam)
  buf[20] = center[0]; buf[21] = center[1]; buf[22] = center[2]
  buf[23] = frame[0][0]; buf[24] = frame[0][1]; buf[25] = frame[0][2]
  buf[26] = frame[1][0]; buf[27] = frame[1][1]; buf[28] = frame[1][2]
  buf[29] = frame[2][0]; buf[30] = frame[2][1]; buf[31] = frame[2][2]
  buf[32] = quadrant[0]; buf[33] = quadrant[1]; buf[34] = quadrant[2]
  buf[35] = pointer?.x ?? 0; buf[36] = pointer?.y ?? 0
  writeF64(w, buf)
  writeU32(w, w.sm_u32_a, [mode, lockMoveMask, flags, activeId])
  const hit = w.sm_transform_layout()
  const m = new Float64Array(w.memory.buffer, w.sm_meta_f64(), 3)
  quadrant[0] = m[0]!; quadrant[1] = m[1]!; quadrant[2] = m[2]!
  return hit
}

export function rustPair(x: number, y: number): number {
  return wasm().sm_pair(x, y) >>> 0
}

export function rustOir2Begin(samples: number, shadow: boolean, resident: boolean) {
  wasm().sm_oir2_begin(samples, shadow ? 1 : 0, resident ? 1 : 0)
}

export function rustOir2AddMesh(vertices: Float32Array, indices: Uint32Array): number {
  const w = wasm()
  writeF32(w, w.sm_f32_a, vertices)
  writeU32(w, w.sm_u32_a, indices)
  return w.sm_oir2_add_mesh()
}

export function rustOir2AddDraw(
  meshId: number,
  indexCount: number,
  vertexCount: number,
  capacity: number,
  defaultSurface: readonly [number, number, number, number],
  defaultFlags: number,
  slotFlags: Uint32Array,
  slotModels: Float32Array,
  slotColors: Float32Array,
  slotSurfaces: Uint32Array,
) {
  const w = wasm()
  writeU32(w, w.sm_u32_a, [
    meshId >>> 0, indexCount, vertexCount, capacity,
    defaultSurface[0], defaultSurface[1], defaultSurface[2], defaultSurface[3], defaultFlags,
  ])
  writeU32(w, w.sm_u32_b, slotFlags)
  writeF32(w, w.sm_f32_a, slotModels)
  writeF32(w, w.sm_f32_b, slotColors)
  writeU32(w, w.sm_u32_c, slotSurfaces)
  w.sm_oir2_add_draw()
}

export function rustOir2Finish(): Uint8Array {
  const w = wasm()
  const err = w.sm_oir2_finish()
  if (err === 1) throw Error('Too many instances in a draw')
  const words = new Uint32Array(w.memory.buffer, w.sm_out_u32(), w.sm_out_u32_len()).slice()
  return new Uint8Array(words.buffer)
}

export function rustRollersNew(): number { return wasm().sm_rollers_new() }
export function rustRollersDrop(id: number) { wasm().sm_rollers_drop(id) }
export function rustRollersRevision(id: number): number { return wasm().sm_rollers_revision(id) >>> 0 }
export function rustRollersAllocate(id: number): number { return wasm().sm_rollers_allocate(id) >>> 0 }
export function rustRollersRelease(id: number, row: number) { wasm().sm_rollers_release(id, row) }
export function rustRollersDrive(id: number, row: number, speed: number, offset?: number) {
  wasm().sm_rollers_drive(id, row, speed, offset !== undefined ? 1 : 0, offset ?? 0)
}
export function rustRollersReset(id: number, row: number) { wasm().sm_rollers_reset(id, row) }
export function rustRollersSetTime(id: number, seconds: number) { wasm().sm_rollers_set_time(id, seconds) }
export function rustRollersAngle(id: number, row: number): number { return wasm().sm_rollers_angle(id, row) }
export function rustRollersGet(id: number, row: number): number { return wasm().sm_rollers_get(id, row) >>> 0 }
export function rustRollersSnapshot(id: number): Float64Array {
  const w = wasm()
  w.sm_rollers_snapshot(id)
  return new Float64Array(w.memory.buffer, w.sm_out_f64(), w.sm_out_f64_len()).slice()
}
export function rustRollersFlush(id: number, rebuild: boolean): Uint32Array | null {
  const w = wasm()
  if (!w.sm_rollers_flush(id, rebuild ? 1 : 0)) return null
  return new Uint32Array(w.memory.buffer, w.sm_out_u32(), w.sm_out_u32_len()).slice()
}

export function rustDragTranslation(base: Float64Array, roots: readonly (readonly number[])[]): Float64Array | null {
  const w = wasm()
  const cur = new Float64Array(roots.length * 16)
  for (let i = 0; i < roots.length; i++) cur.set(roots[i]!, i * 16)
  writeF64(w, base, w.sm_f64_a)
  writeF64(w, cur, w.sm_f64_b)
  if (!w.sm_drag_translation()) return null
  const m = new Float64Array(w.memory.buffer, w.sm_meta_f64(), 3)
  return Float64Array.of(m[0]!, m[1]!, m[2]!)
}

export function rustGatherBodyPoses(
  rows: Uint32Array, positions: Float32Array, quats: Float32Array, rotate: boolean,
): { positions: Float32Array; rotations: Float32Array } {
  const w = wasm()
  writeU32(w, w.sm_u32_a, rows)
  writeF32(w, w.sm_f32_a, positions)
  writeF32(w, w.sm_f32_b, rotate ? quats : undefined)
  w.sm_gather_body_poses(rotate ? 1 : 0)
  const n = rows.length
  const out = new Float32Array(w.memory.buffer, w.sm_out_f32(), w.sm_out_f32_len())
  return {
    positions: out.subarray(0, 3 * n).slice(),
    rotations: rotate ? out.subarray(3 * n, 7 * n).slice() : new Float32Array(0),
  }
}

export function rustNodeMotionOffset(
  base: readonly number[], back: readonly number[], axis: Vec3, isSlide: boolean, travel: number,
): number[] {
  const w = wasm()
  const data = new Float64Array(36)
  data.set(base, 0)
  data.set(back, 16)
  data[32] = axis[0]; data[33] = axis[1]; data[34] = axis[2]; data[35] = travel
  writeF64(w, data)
  w.sm_node_motion_offset(isSlide ? 1 : 0)
  return Array.from(new Float64Array(w.memory.buffer, w.sm_out_f64(), 16))
}

export function rustFabricStrip(uv: readonly number[], sign: number, distance: number, rate: number, time: number): [number, number] {
  const w = wasm()
  writeF64(w, [uv[0] ?? 1, uv[1] ?? 0, uv[2] ?? 1, uv[3] ?? 0, sign, distance, rate, time])
  w.sm_fabric_strip()
  const out = new Uint32Array(w.memory.buffer, w.sm_out_u32(), 2)
  return [out[0]!, out[1]!]
}

export function rustWarehouseTileFit(min: readonly number[], max: readonly number[], sectionSize: number, halfWallHeight: number) {
  const w = wasm()
  writeF64(w, [min[0]!, min[1]!, min[2]!, max[0]!, max[1]!, max[2]!, sectionSize, halfWallHeight])
  if (!w.sm_warehouse_tile_fit()) throw Error('Empty warehouse module')
  const meta = new Float64Array(w.memory.buffer, w.sm_meta_f64(), 4)
  return {
    width: meta[0]!,
    anchor: [meta[1]!, meta[2]!, meta[3]!] as Vec3,
    fit: Array.from(new Float64Array(w.memory.buffer, w.sm_out_f64(), 16)),
  }
}

export function rustWarehouseDockLeaf(base: readonly number[], mesh: readonly number[], amount: number, dockOpeningHeight: number, kind: 0 | 1 | 2): number[] {
  const w = wasm()
  const data = new Float64Array(34)
  data.set(base, 0)
  data.set(mesh, 16)
  data[32] = amount; data[33] = dockOpeningHeight
  writeF64(w, data)
  w.sm_warehouse_dock_leaf(kind)
  return Array.from(new Float64Array(w.memory.buffer, w.sm_out_f64(), 16))
}

export function rustWarehouseColumns(coords: readonly { x: number; z: number }[], height: number, size: number): Float64Array {
  const w = wasm()
  const xz = new Float64Array(coords.length * 2)
  for (let i = 0; i < coords.length; i++) {
    xz[2 * i] = coords[i]!.x
    xz[2 * i + 1] = coords[i]!.z
  }
  writeF64(w, xz)
  w.sm_warehouse_columns(height, size)
  return new Float64Array(w.memory.buffer, w.sm_out_f64(), w.sm_out_f64_len()).slice()
}

export function rustLegStationMatrices(
  base: readonly number[], width: number, height: number, dir: number, frameDepth: number | undefined, room: number, slope: number,
): { boxes: number[][]; bolts: number[][] } {
  const w = wasm()
  const data = new Float64Array(23)
  data.set(base, 0)
  data[16] = width; data[17] = height; data[18] = dir
  data[19] = typeof frameDepth === 'number' ? 1 : 0; data[20] = frameDepth ?? 0
  data[21] = room; data[22] = slope
  writeF64(w, data)
  w.sm_leg_station_matrices()
  const meta = new Float64Array(w.memory.buffer, w.sm_meta_f64(), 2)
  const nb = meta[0]!, nl = meta[1]!
  const flat = new Float64Array(w.memory.buffer, w.sm_out_f64(), w.sm_out_f64_len())
  const boxes: number[][] = []
  for (let i = 0; i < nb; i++) boxes.push(Array.from(flat.subarray(i * 16, i * 16 + 16)))
  const bolts: number[][] = []
  for (let i = 0; i < nl; i++) bolts.push(Array.from(flat.subarray((nb + i) * 16, (nb + i) * 16 + 16)))
  return { boxes, bolts }
}

export function rustDistanceUnderRoof(
  center: { x: number; y: number; z: number },
  dir: { x: number; y: number; z: number },
  dist: number,
  shells: readonly { x: number; y: number; z: number; rotationY: number; hx: number; hz: number; eave: number }[],
  minDist: number,
  roofHideSin: number,
  clearance: number,
): number {
  const w = wasm()
  const data = new Float64Array(10 + shells.length * 7)
  data[0] = center.x; data[1] = center.y; data[2] = center.z
  data[3] = dir.x; data[4] = dir.y; data[5] = dir.z
  data[6] = dist; data[7] = minDist; data[8] = roofHideSin; data[9] = clearance
  for (let i = 0; i < shells.length; i++) {
    const s = shells[i]!, o = 10 + i * 7
    data[o] = s.x; data[o + 1] = s.y; data[o + 2] = s.z; data[o + 3] = s.rotationY
    data[o + 4] = s.hx; data[o + 5] = s.hz; data[o + 6] = s.eave
  }
  writeF64(w, data)
  return w.sm_distance_under_roof()
}

export function rustSnapOrbitAngles(theta: number, phi: number, minPhi: number, maxPhi: number): { theta: number; phi: number; axis: boolean } | null {
  const w = wasm()
  if (!w.sm_snap_orbit_angles(theta, phi, minPhi, maxPhi)) return null
  const m = new Float64Array(w.memory.buffer, w.sm_meta_f64(), 3)
  return { theta: m[0]!, phi: m[1]!, axis: m[2]! !== 0 }
}

export function rustGripDrawBox(
  cam: CamBasisInput, frame: readonly number[], offset: readonly [number, number, number],
  half: readonly [number, number, number], width: number, color: number,
) {
  const w = wasm()
  const buf = new Float64Array(43)
  packCam(buf, 0, cam)
  buf.set(frame, 20)
  buf[36] = offset[0]; buf[37] = offset[1]; buf[38] = offset[2]
  buf[39] = half[0]; buf[40] = half[1]; buf[41] = half[2]
  buf[42] = width
  writeF64(w, buf)
  w.sm_grip_draw_box(color >>> 0)
}

export function rustRobotArcPoints(center: Vec3, axis: Vec3, arm: Vec3, lo: number, hi: number, angle: number): Vec3[] {
  const w = wasm()
  writeF64(w, [center[0], center[1], center[2], axis[0], axis[1], axis[2], arm[0], arm[1], arm[2], lo, hi, angle])
  w.sm_robot_arc_points()
  const out = new Float64Array(w.memory.buffer, w.sm_out_f64(), w.sm_out_f64_len())
  const pts: Vec3[] = []
  for (let i = 0; i < out.length; i += 3) pts.push([out[i]!, out[i + 1]!, out[i + 2]!])
  return pts
}

export function rustGuardWallWorldPoints(
  partPos: readonly [number, number, number], rotY: number, samplesXya: Float64Array, lift: number, halfW: number, zSign: number,
): Vec3[] {
  const w = wasm()
  const buf = new Float64Array(7 + samplesXya.length)
  buf[0] = partPos[0]; buf[1] = partPos[1]; buf[2] = partPos[2]
  buf[3] = rotY; buf[4] = lift; buf[5] = halfW; buf[6] = zSign
  buf.set(samplesXya, 7)
  writeF64(w, buf)
  w.sm_guard_wall_world_points()
  const out = new Float64Array(w.memory.buffer, w.sm_out_f64(), w.sm_out_f64_len())
  const pts: Vec3[] = []
  for (let i = 0; i < out.length; i += 3) pts.push([out[i]!, out[i + 1]!, out[i + 2]!])
  return pts
}

export function rustPackHighlights(rows: Uint32Array, colors: Uint32Array): Uint32Array {
  const w = wasm()
  writeU32(w, w.sm_u32_a, rows)
  writeU32(w, w.sm_u32_b, colors)
  w.sm_pack_highlights()
  return new Uint32Array(w.memory.buffer, w.sm_out_u32(), w.sm_out_u32_len()).slice()
}

export function rustCargoCarryMatrix(from: Vec3, target: Vec3, dt: number, remaining: number, hasRemaining: boolean, yaw: number): number[] {
  const w = wasm()
  writeF64(w, [from[0], from[1], from[2], target[0], target[1], target[2], dt, remaining, hasRemaining ? 1 : 0, yaw])
  w.sm_cargo_carry_matrix()
  return Array.from(new Float64Array(w.memory.buffer, w.sm_out_f64(), 16))
}
