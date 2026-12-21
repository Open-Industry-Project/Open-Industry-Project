import { SCALAR_TYPES, type BinOp, type ScalarType, type Token } from './types'

export type OutlineKind = 'program' | 'functionBlock' | 'function' | 'class' | 'interface' | 'configuration' | 'type'

export interface OutlineEntry {
  kind: OutlineKind
  name: string
  start: number
  end: number
  line: number
}

export interface SourceSectionInfo {
  hasError: boolean
  hasConfiguration: boolean
  configurationOffset: number | null
  hasTopLevelStatements: boolean
  programTypes: string[]
  intervals: Record<string, number>
}

export interface CompilerHost {
  build(source: Uint16Array): Uint8Array
  held(source: Uint16Array, apply: number, input: number, wide: number): Uint8Array
  issues(source: Uint16Array): Uint32Array
  outline(source: Uint16Array): Uint32Array
  textRefs(source: Uint16Array, name: Uint16Array): Uint32Array
  sections?(source: Uint16Array): Uint32Array
  located?(source: Uint16Array): Uint8Array
  sourceWords?(source: Uint16Array): Uint8Array
  valueRefs?(source: Uint16Array): Uint32Array
  surface?(source: Uint16Array, tags: Uint16Array): Uint8Array
  queryJson?(op: number, source: Uint16Array, input: Uint8Array): Uint8Array
  read(source: Uint16Array): Uint32Array
  edit(base: number, from: number, to: number, insert: Uint16Array): Uint32Array
  plan(input: Uint32Array): Uint32Array
  emit(input: Uint8Array): Uint8Array
  hostCompile?(source: Uint16Array): Uint8Array
  hostDispose?(id: number): void
  hostScan?(id: number, dt: number): Uint8Array
  hostScanTask?(id: number, index: number, dt: number, release: number): Uint8Array
  hostTaskRan?(id: number, index: number): boolean
  hostApplyHeld?(id: number): void
  hostCall?(id: number, op: number, input?: Uint8Array): Uint8Array
  hostStage?(id: number, source: Uint16Array): number
  hostCommitStage?(id: number, token: number): boolean
  controllerMemory?(ctrlId: number): WebAssembly.Memory | undefined
}

export const scalarId = Object.fromEntries(SCALAR_TYPES.map((type, i) => [type, i])) as Record<ScalarType, number>
export const operators: Record<BinOp, number> = {
  '=': 1, '<>': 1, '<': 1, '<=': 1, '>': 1, '>=': 1,
  AND: 2, OR: 2, XOR: 2, '+': 3, '-': 4, '*': 5, '/': 6, MOD: 7,
}

const trees = new WeakMap<readonly Token[], Uint32Array>()
// Rust assigns identities within one compiler session. The parser still
// verifies that both keyword tokens surround the body it is reading.
const blocks = new WeakMap<readonly Token[], Uint32Array>()
export function blockRecords(tokens: readonly Token[]): Uint32Array | undefined {
  return blocks.get(tokens)
}
export function parsedTokens(tokens: readonly Token[]): Uint32Array | undefined {
  return trees.get(tokens)
}

export function rememberParse(tokens: readonly Token[], records: Uint32Array): void {
  const offset = records.byteOffset + records.byteLength
  const tail = new Uint32Array(records.buffer, offset)
  const count = tail.at(-1)!
  const end = tail.length - 1 - count * 3
  if (end < 0) throw Error('PLC compiler block index mismatch')
  if (end) trees.set(tokens, tail.subarray(0, end))
  if (count) blocks.set(tokens, tail.subarray(end, -1))
}

// The runtime and its Wasm helpers load alongside the selected host.
export type RustCompiler = ReturnType<typeof import('./compilerHost').compilerFrom>
// The headless host can install a compiler on first use while this is undefined.
// Explicitly clearing the compiler sets null and suppresses that automatic install.
let active: RustCompiler | null | undefined
export function compiler(): RustCompiler | undefined {
  return active ?? undefined
}

export function canAutoInstallCompiler(): boolean {
  return active === undefined
}

/** Install the backend for this realm and return a function that restores the previous one. */
export function installCompiler(next: RustCompiler | undefined): () => void {
  const previous = active
  active = next ?? null
  return () => { active = previous }
}
