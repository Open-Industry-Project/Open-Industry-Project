import { base64ToBytes } from '../core/parts/partAssets'
import { compilerBytes } from './oipCompiler.generated'
import type { CompilerHost } from './rustCompiler'
import { compilerFrom } from './compilerHost'
import { createControllerHost } from './worldController'

interface Exports {
  memory: WebAssembly.Memory
  source(len: number): number
  target(len: number): number
  build(): number
  specialize(): number
  held(apply: number, input: number, wide: number): number
  issues(): number
  outline(): number
  text_refs(): number
  sections(): number
  located(): number
  source_words(): number
  value_refs(): number
  surface(): number
  query_json(op: number): number
  read(): number
  edit(base: number, from: number, to: number): number
  words(): number
  body(len: number): number
  plan(): number
  input(len: number): number
  assemble(): number
  bytes(): number
  host_compile(): number
  host_dispose(id: number): void
  host_scan(id: number, dt: number): number
  host_scan_task(id: number, index: number, dt: number, release: number): number
  host_task_ran(id: number, index: number): number
  host_apply_held(id: number): void
  host_call(id: number, op: number): number
  host_stage(id: number): number
  host_commit_stage(id: number, token: number): number
}

let module: WebAssembly.Module | undefined

/** Let the browser compile off the UI thread when the page opens a program. */
export async function prepareWasmCompiler() {
  module ??= await WebAssembly.compile(base64ToBytes(compilerBytes)! as Uint8Array<ArrayBuffer>)
  return wasmCompiler()
}

function instance(): { wasm: Exports; memoryOf: (ctrlId: number) => WebAssembly.Memory | undefined } {
  module ??= new WebAssembly.Module(base64ToBytes(compilerBytes)! as Uint8Array<ArrayBuffer>)
  const memBox: { current: WebAssembly.Memory | null } = { current: null }
  const host = createControllerHost(() => memBox.current!)
  const wasm = new WebAssembly.Instance(module, { controller: host.imports }).exports as unknown as Exports
  memBox.current = wasm.memory
  return { wasm, memoryOf: host.memoryOf }
}

/** Generate ordinary ST using a private compiler session, independent of editor edits. */
export function specializeFunctions(source: string, types: readonly string[]): string {
  const { wasm } = instance()
  const write = (ptr: number, text: string) => {
    const units = new Uint16Array(wasm.memory.buffer, ptr, text.length)
    for (let i = 0; i < text.length; i++) units[i] = text.charCodeAt(i)
  }
  const targets = types.join(',')
  write(wasm.source(source.length), source)
  write(wasm.target(targets.length), targets)
  const ptr = wasm.specialize()
  const result = new Uint8Array(wasm.memory.buffer, ptr, wasm.bytes())
  const text = new TextDecoder().decode(result.subarray(1))
  if (result[0] !== 0) throw Error(text || 'Failed to specialize the ST library')
  return text
}

export function wasmHost(): CompilerHost {
  const { wasm, memoryOf } = instance()
  // Allocations can grow memory. Resolve the view after calling Rust and
  // copy the result once so a later edit cannot invalidate a cached tree.
  const output = (ptr: number) => new Uint8Array(wasm.memory.buffer, ptr, wasm.bytes()).slice()
  const writeSource = (source: Uint16Array) => {
    const ptr = wasm.source(source.length)
    new Uint16Array(wasm.memory.buffer, ptr, source.length).set(source)
  }
  const writeInput = (bytes?: Uint8Array) => {
    const len = bytes?.length ?? 0
    const ptr = wasm.input(len)
    if (len) new Uint8Array(wasm.memory.buffer, ptr, len).set(bytes!)
  }
  return {
    build(source) {
      writeSource(source)
      return output(wasm.build())
    },
    held(source, apply, input, wide) {
      writeSource(source)
      return output(wasm.held(apply, input, wide))
    },
    issues(source) {
      writeSource(source)
      const ptr = wasm.issues()
      return new Uint32Array(wasm.memory.buffer, ptr, wasm.words()).slice()
    },
    outline(source) {
      writeSource(source)
      const ptr = wasm.outline()
      return new Uint32Array(wasm.memory.buffer, ptr, wasm.words()).slice()
    },
    textRefs(source, name) {
      writeSource(source)
      const ptr = wasm.target(name.length)
      new Uint16Array(wasm.memory.buffer, ptr, name.length).set(name)
      const result = wasm.text_refs()
      return new Uint32Array(wasm.memory.buffer, result, wasm.words()).slice()
    },
    sections(source) {
      writeSource(source)
      const ptr = wasm.sections()
      return new Uint32Array(wasm.memory.buffer, ptr, wasm.words()).slice()
    },
    located(source) {
      writeSource(source)
      return output(wasm.located())
    },
    sourceWords(source) {
      writeSource(source)
      return output(wasm.source_words())
    },
    valueRefs(source) {
      writeSource(source)
      const ptr = wasm.value_refs()
      return new Uint32Array(wasm.memory.buffer, ptr, wasm.words()).slice()
    },
    surface(source, tags) {
      writeSource(source)
      const ptr = wasm.target(tags.length)
      new Uint16Array(wasm.memory.buffer, ptr, tags.length).set(tags)
      return output(wasm.surface())
    },
    queryJson(op, source, input) {
      writeSource(source)
      writeInput(input)
      return output(wasm.query_json(op))
    },
    read(source) {
      writeSource(source)
      const tree = wasm.read()
      return new Uint32Array(wasm.memory.buffer, tree, wasm.words()).slice()
    },
    edit(base, from, to, insert) {
      writeSource(insert)
      const tree = wasm.edit(base, from, to)
      return new Uint32Array(wasm.memory.buffer, tree, wasm.words()).slice()
    },
    plan(input) {
      const ptr = wasm.body(input.length)
      new Uint32Array(wasm.memory.buffer, ptr, input.length).set(input)
      const result = wasm.plan()
      return new Uint32Array(wasm.memory.buffer, result, wasm.words()).slice()
    },
    emit(input) {
      writeInput(input)
      return output(wasm.assemble())
    },
    hostCompile(source) {
      writeSource(source)
      return output(wasm.host_compile())
    },
    hostDispose(id) {
      wasm.host_dispose(id)
    },
    hostScan(id, dt) {
      return output(wasm.host_scan(id, dt))
    },
    hostScanTask(id, index, dt, release) {
      return output(wasm.host_scan_task(id, index, dt, release))
    },
    hostTaskRan(id, index) {
      return wasm.host_task_ran(id, index) !== 0
    },
    hostApplyHeld(id) {
      wasm.host_apply_held(id)
    },
    hostCall(id, op, input) {
      writeInput(input)
      return output(wasm.host_call(id, op))
    },
    hostStage(id, source) {
      writeSource(source)
      return wasm.host_stage(id)
    },
    hostCommitStage(id, token) {
      return wasm.host_commit_stage(id, token) !== 0
    },
    controllerMemory: memoryOf,
  }
}

export function wasmCompiler() {
  return compilerFrom(wasmHost())
}
