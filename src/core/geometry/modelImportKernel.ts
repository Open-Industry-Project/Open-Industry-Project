import { modelImportBytes } from '../oipModelImport.generated'
import { base64ToBytes } from '../parts/partAssets'

interface Exports {
  memory: { buffer: ArrayBuffer }
  mi_u8_a(n: number): number
  mi_u8_b(n: number): number
  mi_f32_a(n: number): number
  mi_f32_b(n: number): number
  mi_f32_c(n: number): number
  mi_f64_a(n: number): number
  mi_u32_a(n: number): number
  mi_u32_b(n: number): number
  mi_out_u8(): number
  mi_out_u8_len(): number
  mi_out_f32_a(): number
  mi_out_f32_a_len(): number
  mi_out_f32_b(): number
  mi_out_f32_b_len(): number
  mi_out_f32_c(): number
  mi_out_f32_c_len(): number
  mi_out_f64(): number
  mi_out_f64_len(): number
  mi_out_u32(): number
  mi_out_u32_len(): number
  mi_meta_f64(): number
  mi_weld(): void
  mi_bake(start: number, count: number, flipV: number): number
  mi_primitive(kind: number, a: number, b: number, c: number): number
  mi_read_stl(): number
  mi_read_obj(): number
  mi_step_process(mergeByColour: number, zUp: number): number
  mi_usd_merge(): number
  mi_parse_xml(): number
  mi_read_collada(): number
  mi_parse_urdf(): number
  mi_parse_urdf_root(): number
  mi_parse_srdf(): number
  mi_rpy_to_quat(r: number, p: number, y: number): void
  mi_resolve_mesh_path(): number
  mi_is_xacro_text(): number
  mi_is_xacro_entry(): number
  mi_eval_xacro_expr(): number
  mi_expand_xacro_step(): number
  mi_pack_glb(): void
  mi_link_meshes_to_glb(): number
}

declare const WebAssembly: {
  Module: new (bytes: Uint8Array) => object
  Instance: new (module: object) => { exports: Exports }
}

let utf8Dec: TextDecoder | undefined
let utf8EncInst: TextEncoder | undefined
const decodeUtf8 = (bytes: Uint8Array): string => (utf8Dec ??= new TextDecoder()).decode(bytes)
const encodeUtf8 = (text: string): Uint8Array => (utf8EncInst ??= new TextEncoder()).encode(text)

let cached: Exports | undefined
function wasm(): Exports {
  if (!cached) {
    const bytes = base64ToBytes(modelImportBytes())!
    cached = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports
  }
  return cached
}

function copyF32(dst: Float32Array, src: ArrayLike<number>, offset = 0) {
  if (src instanceof Float32Array) dst.set(src, offset)
  else for (let i = 0; i < src.length; i++) dst[offset + i] = src[i]!
}

function copyU32(dst: Uint32Array, src: ArrayLike<number>, offset = 0) {
  if (src instanceof Uint32Array) dst.set(src, offset)
  else for (let i = 0; i < src.length; i++) dst[offset + i] = src[i]!
}

export function rustWeld(
  pos: Float32Array,
  nrm?: Float32Array,
  uv?: Float32Array,
  idx?: Uint32Array,
): { pos: Float32Array; nrm: Float32Array; uv?: Float32Array; idx: Uint32Array } {
  const w = wasm()
  const pPtr = w.mi_f32_a(pos.length)
  const nPtr = w.mi_f32_b(nrm?.length ?? 0)
  const uPtr = w.mi_f32_c(uv?.length ?? 0)
  const iPtr = w.mi_u32_a(idx?.length ?? 0)
  const buf = w.memory.buffer
  new Float32Array(buf, pPtr, pos.length).set(pos)
  if (nrm?.length) new Float32Array(buf, nPtr, nrm.length).set(nrm)
  if (uv?.length) new Float32Array(buf, uPtr, uv.length).set(uv)
  if (idx?.length) new Uint32Array(buf, iPtr, idx.length).set(idx)
  w.mi_weld()
  const outBuf = w.memory.buffer
  const outUvLen = w.mi_out_f32_c_len()
  return {
    pos: new Float32Array(outBuf, w.mi_out_f32_a(), w.mi_out_f32_a_len()).slice(),
    nrm: new Float32Array(outBuf, w.mi_out_f32_b(), w.mi_out_f32_b_len()).slice(),
    uv: outUvLen ? new Float32Array(outBuf, w.mi_out_f32_c(), outUvLen).slice() : undefined,
    idx: new Uint32Array(outBuf, w.mi_out_u32(), w.mi_out_u32_len()).slice(),
  }
}

export function rustBakeMesh(
  pos: Float32Array,
  nrm: Float32Array,
  uv: Float32Array | undefined,
  idx: Uint16Array | Uint32Array,
  world: readonly number[],
  start: number,
  count: number,
  flipV: boolean,
): { pos: Float32Array; nrm: Float32Array; uv?: Float32Array; idx: Uint32Array } {
  const w = wasm()
  const pPtr = w.mi_f32_a(pos.length)
  const nPtr = w.mi_f32_b(nrm.length)
  const uPtr = w.mi_f32_c(uv?.length ?? 0)
  const iPtr = w.mi_u32_a(idx.length)
  const mPtr = w.mi_f64_a(16)
  const buf = w.memory.buffer
  new Float32Array(buf, pPtr, pos.length).set(pos)
  new Float32Array(buf, nPtr, nrm.length).set(nrm)
  if (uv?.length) new Float32Array(buf, uPtr, uv.length).set(uv)
  copyU32(new Uint32Array(buf, iPtr, idx.length), idx)
  const mat = new Float64Array(buf, mPtr, 16)
  for (let i = 0; i < 16; i++) mat[i] = world[i]!
  if (w.mi_bake(start, count, flipV ? 1 : 0) !== 0) throw new Error('Model index outside vertex buffer')
  const outBuf = w.memory.buffer
  const outUvLen = w.mi_out_f32_c_len()
  return {
    pos: new Float32Array(outBuf, w.mi_out_f32_a(), w.mi_out_f32_a_len()).slice(),
    nrm: new Float32Array(outBuf, w.mi_out_f32_b(), w.mi_out_f32_b_len()).slice(),
    uv: outUvLen ? new Float32Array(outBuf, w.mi_out_f32_c(), outUvLen).slice() : undefined,
    idx: new Uint32Array(outBuf, w.mi_out_u32(), w.mi_out_u32_len()).slice(),
  }
}

export function rustPrimitiveGeometry(
  kind: 'box' | 'cylinder' | 'sphere',
  a: number,
  b = 0,
  c = 0,
): { pos: Float32Array; nrm: Float32Array; idx: Uint32Array } | null {
  const w = wasm()
  const k = kind === 'box' ? 0 : kind === 'cylinder' ? 1 : 2
  if (!w.mi_primitive(k, a, b, c)) return null
  const outBuf = w.memory.buffer
  return {
    pos: new Float32Array(outBuf, w.mi_out_f32_a(), w.mi_out_f32_a_len()).slice(),
    nrm: new Float32Array(outBuf, w.mi_out_f32_b(), w.mi_out_f32_b_len()).slice(),
    idx: new Uint32Array(outBuf, w.mi_out_u32(), w.mi_out_u32_len()).slice(),
  }
}

export function rustReadStl(data: ArrayBuffer): { pos: Float32Array; nrm?: Float32Array } {
  const w = wasm()
  const bytes = new Uint8Array(data)
  const ptr = w.mi_u8_a(bytes.length)
  new Uint8Array(w.memory.buffer, ptr, bytes.length).set(bytes)
  const err = w.mi_read_stl()
  if (err === 1) throw new Error('Invalid binary STL position')
  if (err !== 0) throw new Error('Invalid STL triangles')
  const outBuf = w.memory.buffer
  const nrmLen = w.mi_out_f32_b_len()
  return {
    pos: new Float32Array(outBuf, w.mi_out_f32_a(), w.mi_out_f32_a_len()).slice(),
    nrm: nrmLen ? new Float32Array(outBuf, w.mi_out_f32_b(), nrmLen).slice() : undefined,
  }
}

export function rustReadObj(text: string): { material: string; pos: Float32Array; nrm?: Float32Array; uv?: Float32Array }[] {
  const w = wasm()
  const bytes = encodeUtf8(text)
  const ptr = w.mi_u8_a(bytes.length)
  new Uint8Array(w.memory.buffer, ptr, bytes.length).set(bytes)
  const err = w.mi_read_obj()
  if (err === 1) throw new Error('Invalid OBJ coordinate')
  if (err === 2) throw new Error('Invalid OBJ vertex index')
  if (err !== 0) throw new Error('Invalid OBJ file')
  const outBuf = w.memory.buffer
  const names = new Uint8Array(outBuf, w.mi_out_u8(), w.mi_out_u8_len())
  const allPos = new Float32Array(outBuf, w.mi_out_f32_a(), w.mi_out_f32_a_len())
  const allNrm = new Float32Array(outBuf, w.mi_out_f32_b(), w.mi_out_f32_b_len())
  const allUv = new Float32Array(outBuf, w.mi_out_f32_c(), w.mi_out_f32_c_len())
  const meta = new Uint32Array(outBuf, w.mi_out_u32(), w.mi_out_u32_len())
  const groups: { material: string; pos: Float32Array; nrm?: Float32Array; uv?: Float32Array }[] = []
  let mo = 0, po = 0, no = 0, uo = 0
  for (let i = 0; i < meta.length; i += 4) {
    const ml = meta[i]!, pl = meta[i + 1]!, nl = meta[i + 2]!, ul = meta[i + 3]!
    groups.push({
      material: decodeUtf8(names.subarray(mo, mo + ml)),
      pos: allPos.subarray(po, po + pl).slice(),
      nrm: nl ? allNrm.subarray(no, no + nl).slice() : undefined,
      uv: ul ? allUv.subarray(uo, uo + ul).slice() : undefined,
    })
    mo += ml; po += pl; no += nl; uo += ul
  }
  return groups
}

export interface RustStepGroup {
  sourceIndex: number
  colour: [number, number, number]
  pos: Float32Array
  nrm: Float32Array | null
  idx: Uint32Array
  min: [number, number, number]
  max: [number, number, number]
}

export function rustStepProcess(
  solids: readonly { colour: [number, number, number]; pos: ArrayLike<number>; nrm?: ArrayLike<number>; idx: ArrayLike<number> }[],
  minPartMm: number,
  mergeByColour: boolean,
  zUp: boolean,
): { skipped: number; size: [number, number, number]; groups: RustStepGroup[] } {
  const w = wasm()
  let totalP = 0, totalN = 0, totalI = 0
  for (const s of solids) {
    totalP += s.pos.length
    totalN += s.nrm?.length === s.pos.length ? s.nrm.length : 0
    totalI += s.idx.length
  }
  const pPtr = w.mi_f32_a(totalP)
  const nPtr = w.mi_f32_b(totalN)
  const iPtr = w.mi_u32_a(totalI)
  const mPtr = w.mi_u32_b(solids.length * 3)
  const cPtr = w.mi_f64_a(1 + solids.length * 3)
  const buf = w.memory.buffer
  const pDst = new Float32Array(buf, pPtr, totalP)
  const nDst = new Float32Array(buf, nPtr, totalN)
  const iDst = new Uint32Array(buf, iPtr, totalI)
  const mDst = new Uint32Array(buf, mPtr, solids.length * 3)
  const cDst = new Float64Array(buf, cPtr, 1 + solids.length * 3)
  cDst[0] = minPartMm
  let po = 0, no = 0, io = 0
  for (let k = 0; k < solids.length; k++) {
    const s = solids[k]!
    copyF32(pDst, s.pos, po)
    const hasNrm = s.nrm?.length === s.pos.length
    if (hasNrm) copyF32(nDst, s.nrm!, no)
    copyU32(iDst, s.idx, io)
    mDst[3 * k] = s.pos.length
    mDst[3 * k + 1] = hasNrm ? s.nrm!.length : 0
    mDst[3 * k + 2] = s.idx.length
    cDst[1 + 3 * k] = s.colour[0]
    cDst[1 + 3 * k + 1] = s.colour[1]
    cDst[1 + 3 * k + 2] = s.colour[2]
    po += s.pos.length
    if (hasNrm) no += s.nrm!.length
    io += s.idx.length
  }
  if (w.mi_step_process(mergeByColour ? 1 : 0, zUp ? 1 : 0) !== 0) throw new Error('Invalid STEP mesh input')
  const outBuf = w.memory.buffer
  const meta = new Float64Array(outBuf, w.mi_meta_f64(), 5)
  const skipped = meta[0]!
  const size: [number, number, number] = [meta[1]!, meta[2]!, meta[3]!]
  const count = meta[4]!
  const outP = new Float32Array(outBuf, w.mi_out_f32_a(), w.mi_out_f32_a_len())
  const outN = new Float32Array(outBuf, w.mi_out_f32_b(), w.mi_out_f32_b_len())
  const outC = new Float32Array(outBuf, w.mi_out_f32_c(), w.mi_out_f32_c_len())
  const outU = new Uint32Array(outBuf, w.mi_out_u32(), w.mi_out_u32_len())
  const groups: RustStepGroup[] = []
  let gpo = 0, gno = 0, gio = count * 4
  for (let g = 0; g < count; g++) {
    const sourceIndex = outU[4 * g]!
    const pl = outU[4 * g + 1]!, nl = outU[4 * g + 2]!, il = outU[4 * g + 3]!
    const co = g * 9
    groups.push({
      sourceIndex,
      colour: [outC[co]!, outC[co + 1]!, outC[co + 2]!],
      min: [outC[co + 3]!, outC[co + 4]!, outC[co + 5]!],
      max: [outC[co + 6]!, outC[co + 7]!, outC[co + 8]!],
      pos: outP.subarray(gpo, gpo + pl).slice(),
      nrm: nl ? outN.subarray(gno, gno + nl).slice() : null,
      idx: outU.subarray(gio, gio + il).slice(),
    })
    gpo += pl; gno += nl; gio += il
  }
  return { skipped, size, groups }
}

export function rustUsdMerge(
  pieces: readonly { pos: Float32Array; nrm: Float32Array | null; uv: Float32Array | null; idx: Uint32Array }[],
  shift: readonly [number, number, number],
): { pos: Float32Array; nrm: Float32Array | null; uv: Float32Array | null; idx: Uint32Array; min: [number, number, number]; max: [number, number, number] } {
  const w = wasm()
  let totalP = 0, totalN = 0, totalU = 0, totalI = 0
  for (const p of pieces) {
    totalP += p.pos.length
    totalN += p.nrm ? p.nrm.length : 0
    totalU += p.uv ? p.uv.length : 0
    totalI += p.idx.length
  }
  const pPtr = w.mi_f32_a(totalP)
  const nPtr = w.mi_f32_b(totalN)
  const uPtr = w.mi_f32_c(totalU)
  const iPtr = w.mi_u32_a(totalI)
  const mPtr = w.mi_u32_b(pieces.length * 4)
  const sPtr = w.mi_f64_a(3)
  const buf = w.memory.buffer
  const pDst = new Float32Array(buf, pPtr, totalP)
  const nDst = new Float32Array(buf, nPtr, totalN)
  const uDst = new Float32Array(buf, uPtr, totalU)
  const iDst = new Uint32Array(buf, iPtr, totalI)
  const mDst = new Uint32Array(buf, mPtr, pieces.length * 4)
  const sDst = new Float64Array(buf, sPtr, 3)
  sDst[0] = shift[0]; sDst[1] = shift[1]; sDst[2] = shift[2]
  let po = 0, no = 0, uo = 0, io = 0
  for (let k = 0; k < pieces.length; k++) {
    const p = pieces[k]!
    pDst.set(p.pos, po)
    if (p.nrm) nDst.set(p.nrm, no)
    if (p.uv) uDst.set(p.uv, uo)
    iDst.set(p.idx, io)
    mDst[4 * k] = p.pos.length
    mDst[4 * k + 1] = p.nrm ? p.nrm.length : 0
    mDst[4 * k + 2] = p.uv ? p.uv.length : 0
    mDst[4 * k + 3] = p.idx.length
    po += p.pos.length
    if (p.nrm) no += p.nrm.length
    if (p.uv) uo += p.uv.length
    io += p.idx.length
  }
  if (w.mi_usd_merge() !== 0) throw new Error('Invalid USD merge input')
  const outBuf = w.memory.buffer
  const meta = new Float64Array(outBuf, w.mi_meta_f64(), 6)
  const nLen = w.mi_out_f32_b_len()
  const uLen = w.mi_out_f32_c_len()
  return {
    pos: new Float32Array(outBuf, w.mi_out_f32_a(), w.mi_out_f32_a_len()).slice(),
    nrm: nLen ? new Float32Array(outBuf, w.mi_out_f32_b(), nLen).slice() : null,
    uv: uLen ? new Float32Array(outBuf, w.mi_out_f32_c(), uLen).slice() : null,
    idx: new Uint32Array(outBuf, w.mi_out_u32(), w.mi_out_u32_len()).slice(),
    min: [meta[0]!, meta[1]!, meta[2]!],
    max: [meta[3]!, meta[4]!, meta[5]!],
  }
}

function writeUtf8A(w: Exports, text: string): void {
  const bytes = encodeUtf8(text)
  const ptr = w.mi_u8_a(bytes.length)
  new Uint8Array(w.memory.buffer, ptr, bytes.length).set(bytes)
}

function writeUtf8B(w: Exports, text: string): void {
  const bytes = encodeUtf8(text)
  const ptr = w.mi_u8_b(bytes.length)
  new Uint8Array(w.memory.buffer, ptr, bytes.length).set(bytes)
}

function readOutUtf8(w: Exports): string {
  return decodeUtf8(new Uint8Array(w.memory.buffer, w.mi_out_u8(), w.mi_out_u8_len()))
}

export function rustParseXml(src: string, what: string): unknown {
  const w = wasm()
  writeUtf8A(w, src)
  writeUtf8B(w, what)
  const err = w.mi_parse_xml()
  const out = readOutUtf8(w)
  if (err !== 0) throw new Error(out)
  return JSON.parse(out)
}

export function rustReadCollada(text: string): {
  geometry: { pos: Float32Array; nrm?: Float32Array; uv?: Float32Array }
  matrix: number[]
  color: [number, number, number, number]
  map?: string
}[] {
  const w = wasm()
  writeUtf8A(w, text)
  if (w.mi_read_collada() !== 0) throw new Error(readOutUtf8(w))
  const buf = w.memory.buffer
  const counts = new Float64Array(buf, w.mi_meta_f64(), 2)
  const geomCount = counts[0]!
  const instCount = counts[1]!
  const allPos = new Float32Array(buf, w.mi_out_f32_a(), w.mi_out_f32_a_len())
  const allNrm = new Float32Array(buf, w.mi_out_f32_b(), w.mi_out_f32_b_len())
  const allUv = new Float32Array(buf, w.mi_out_f32_c(), w.mi_out_f32_c_len())
  const allF64 = new Float64Array(buf, w.mi_out_f64(), w.mi_out_f64_len())
  const allMap = new Uint8Array(buf, w.mi_out_u8(), w.mi_out_u8_len())
  const meta = new Uint32Array(buf, w.mi_out_u32(), w.mi_out_u32_len())
  const geometries: { pos: Float32Array; nrm?: Float32Array; uv?: Float32Array }[] = []
  let po = 0, no = 0, uo = 0
  for (let g = 0; g < geomCount; g++) {
    const pl = meta[g * 3]!, nl = meta[g * 3 + 1]!, ul = meta[g * 3 + 2]!
    geometries.push({
      pos: allPos.subarray(po, po + pl).slice(),
      ...(nl ? { nrm: allNrm.subarray(no, no + nl).slice() } : {}),
      ...(ul ? { uv: allUv.subarray(uo, uo + ul).slice() } : {}),
    })
    po += pl; no += nl; uo += ul
  }
  const out = []
  const instBase = geomCount * 3
  let mo = 0, fo = 0
  for (let i = 0; i < instCount; i++) {
    const gi = meta[instBase + i * 3]!, hasMap = meta[instBase + i * 3 + 1]!, ml = meta[instBase + i * 3 + 2]!
    const matrix = Array.from(allF64.subarray(fo, fo + 16))
    const color: [number, number, number, number] = [allF64[fo + 16]!, allF64[fo + 17]!, allF64[fo + 18]!, allF64[fo + 19]!]
    const map = hasMap ? decodeUtf8(allMap.subarray(mo, mo + ml)) : undefined
    out.push({
      geometry: geometries[gi]!,
      matrix,
      color,
      ...(map !== undefined ? { map } : {}),
    })
    mo += ml; fo += 20
  }
  return out
}

export function rustParseUrdf(text: string): { ok: true; robot: unknown } | { ok: false; code: 'not-urdf' | 'xacro' | 'no-links'; message: string } {
  const w = wasm()
  writeUtf8A(w, text)
  const err = w.mi_parse_urdf()
  const parsed = JSON.parse(readOutUtf8(w))
  return err === 0 ? { ok: true, robot: parsed } : { ok: false, code: parsed.code, message: parsed.message }
}

export function rustParseUrdfRoot(root: unknown): { ok: true; robot: unknown } | { ok: false; code: 'not-urdf' | 'xacro' | 'no-links'; message: string } {
  const w = wasm()
  writeUtf8A(w, JSON.stringify(root))
  const err = w.mi_parse_urdf_root()
  const parsed = JSON.parse(readOutUtf8(w))
  return err === 0 ? { ok: true, robot: parsed } : { ok: false, code: parsed.code, message: parsed.message }
}

export function rustParseSrdf(text: string): unknown | null {
  const w = wasm()
  writeUtf8A(w, text)
  if (!w.mi_parse_srdf()) return null
  return JSON.parse(readOutUtf8(w))
}

export function rustRpyToQuat(r: number, p: number, y: number): [number, number, number, number] {
  const w = wasm()
  w.mi_rpy_to_quat(r, p, y)
  const m = new Float64Array(w.memory.buffer, w.mi_meta_f64(), 4)
  return [m[0]!, m[1]!, m[2]!, m[3]!]
}

export function rustResolveMeshPath(filename: string, urdfPath: string, paths: readonly string[]): string | null {
  const w = wasm()
  writeUtf8A(w, JSON.stringify({ filename, urdfPath, paths }))
  if (!w.mi_resolve_mesh_path()) return null
  return readOutUtf8(w)
}

export function rustIsXacroText(text: string): boolean {
  const w = wasm()
  writeUtf8A(w, text)
  return w.mi_is_xacro_text() !== 0
}

export function rustIsXacroEntry(text: string): boolean {
  const w = wasm()
  writeUtf8A(w, text)
  return w.mi_is_xacro_entry() !== 0
}

export function rustEvalXacroExpr(src: string, env: Record<string, unknown>): unknown {
  const w = wasm()
  writeUtf8A(w, JSON.stringify({ src, env }))
  const err = w.mi_eval_xacro_expr()
  const out = readOutUtf8(w)
  if (err !== 0) throw new Error(out)
  return JSON.parse(out)
}

export function rustExpandXacroStep(payload: {
  root: string
  paths: readonly string[]
  packages: Record<string, string>
  args: Readonly<Record<string, string>>
  files: Record<string, string | null>
  yamls: Record<string, { kind: 'ok'; value: unknown } | { kind: 'error'; message: string } | { kind: 'missing' }>
}):
  | { status: 'ok'; robot: unknown; args: Record<string, string> }
  | { status: 'need-file'; path: string }
  | { status: 'need-yaml'; path: string }
  | { status: 'error'; code: string; message: string; path?: string; arg?: string; args: Record<string, string> } {
  const w = wasm()
  writeUtf8A(w, JSON.stringify(payload))
  if (w.mi_expand_xacro_step() !== 0) throw new Error('Invalid xacro expansion request')
  return JSON.parse(readOutUtf8(w))
}

export function rustPackGlb(json: Uint8Array, bin: Uint8Array): Uint8Array {
  const w = wasm()
  const jPtr = w.mi_u8_a(json.length)
  const bPtr = w.mi_u8_b(bin.length)
  const buf = w.memory.buffer
  new Uint8Array(buf, jPtr, json.length).set(json)
  new Uint8Array(buf, bPtr, bin.length).set(bin)
  w.mi_pack_glb()
  return new Uint8Array(w.memory.buffer, w.mi_out_u8(), w.mi_out_u8_len()).slice()
}

export function rustLinkMeshesToGlb(
  links: readonly {
    name: string
    pieces: readonly {
      color: [number, number, number, number]
      pos: Float32Array
      nrm: Float32Array | null
      uv?: Float32Array | null
      idx: Uint32Array
      image?: number
    }[]
  }[],
  images: readonly { bytes: Uint8Array; mimeType: string }[],
): { glb: Uint8Array; triangles: number } {
  const w = wasm()
  let totalPos = 0, totalNrm = 0, totalUv = 0, totalIdx = 0, totalImg = 0
  for (const img of images) totalImg += img.bytes.length
  const metaLinks = links.map((link) => ({
    name: link.name,
    pieces: link.pieces.map((p) => {
      totalPos += p.pos.length
      const nLen = p.nrm ? p.nrm.length : 0
      const uLen = p.uv ? p.uv.length : 0
      totalNrm += nLen
      totalUv += uLen
      totalIdx += p.idx.length
      return {
        color: p.color,
        posLen: p.pos.length,
        nrmLen: nLen,
        uvLen: uLen,
        idxLen: p.idx.length,
        ...(p.image !== undefined ? { image: p.image } : {}),
      }
    }),
  }))
  const metaJson = encodeUtf8(
    JSON.stringify({
      links: metaLinks,
      images: images.map((im) => ({ mimeType: im.mimeType, byteLen: im.bytes.length })),
    }),
  )
  const jPtr = w.mi_u8_a(metaJson.length)
  const bPtr = w.mi_u8_b(totalImg)
  const pPtr = w.mi_f32_a(totalPos)
  const nPtr = w.mi_f32_b(totalNrm)
  const uPtr = w.mi_f32_c(totalUv)
  const iPtr = w.mi_u32_a(totalIdx)
  const buf = w.memory.buffer
  new Uint8Array(buf, jPtr, metaJson.length).set(metaJson)
  const imgDst = new Uint8Array(buf, bPtr, totalImg)
  let bo = 0
  for (const im of images) {
    imgDst.set(im.bytes, bo)
    bo += im.bytes.length
  }
  const pDst = new Float32Array(buf, pPtr, totalPos)
  const nDst = new Float32Array(buf, nPtr, totalNrm)
  const uDst = new Float32Array(buf, uPtr, totalUv)
  const iDst = new Uint32Array(buf, iPtr, totalIdx)
  let po = 0, no = 0, uo = 0, io = 0
  for (const link of links) {
    for (const p of link.pieces) {
      pDst.set(p.pos, po); po += p.pos.length
      if (p.nrm) { nDst.set(p.nrm, no); no += p.nrm.length }
      if (p.uv) { uDst.set(p.uv, uo); uo += p.uv.length }
      iDst.set(p.idx, io); io += p.idx.length
    }
  }
  if (w.mi_link_meshes_to_glb() !== 0) throw new Error('Invalid URDF link mesh input')
  const outBuf = w.memory.buffer
  const triangles = new Float64Array(outBuf, w.mi_meta_f64(), 1)[0]!
  const glb = new Uint8Array(outBuf, w.mi_out_u8(), w.mi_out_u8_len()).slice()
  return { glb, triangles }
}
