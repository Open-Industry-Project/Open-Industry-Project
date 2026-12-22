import { hostCopy } from '../hostCopy'
import { coreWasmModule } from '../wasmStore'
import { oipDeclaration } from './oipCompiler'
import type { LogicOp } from './componentLogic'
import type { ComponentOp } from './componentProgram'
import type { PartComponent, PartDefinition, ParamSchema, ParamValue } from './partApi'

declare const WebAssembly: {
  Instance: new (module: object) => { exports: unknown }
}
interface Binder {
  memory: { buffer: ArrayBuffer }
  component_buffer(bytes: number): number
  component_bind(slot: number): number
  component_result(): number
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()
let wasm: Binder | undefined
let next = 0
// Only compiler-owned declarations are immutable. Always copy a sandboxed
// definition again, even if its author passes the same object twice.
interface CacheEntry { slot: number; tags: string[] }
// Keep only the tag names alive when a project releases a definition and its meshes.
const slots = new WeakMap<PartDefinition, CacheEntry>()
const owners: (CacheEntry | undefined)[] = new Array(64).fill(undefined)

// Validation and placement often repeat the same wide binding. Retain one
// result per path. Match full requests, never a Wasm slot.
const MAX_BINDING_UNITS = 4 * 1024 * 1024
// At 128 zones the sorter cut binding for an edit and placement from
// 1.30 ms to 0.28 ms. Rewiring still needs a second Wasm call.
const MIN_SDK_ARRAY_LENGTH = 128
type Ports = Pick<LogicOp, 'inputs' | 'outputs'>
let lastBinding: { request: string; reply: string } | undefined
let lastLayout: { request: string; ports: Ports } | undefined
let lastSdk: { request: string; program: LogicOp; layout: string; ports: Ports; portUnits: number } | undefined

function portDeclaration({ kind, name, inputs, outputs }: LogicOp) {
  return { kind, name, inputs, outputs }
}

function oneLogic(rows: ComponentOp[]) {
  const op = rows[0]
  if (op?.kind !== 'logic' || rows.length !== 1) throw Error('Expected one logic program')
  return op
}

// Without parameter registers or physical components Rust only resolves
// ports. Each caller gets private rows and the current compiler's program.
function withPorts(program: LogicOp, ports: Ports): LogicOp[] {
  return [{
    ...program, code: program.code.slice(), fields: program.fields.slice(), modes: program.modes.slice(),
    inputs: ports.inputs.map(port => ({ ...port })),
    outputs: ports.outputs.map(port => ({ ...port })),
    // Match the full JSON binding path, which serializes negative zero as zero.
    registers: program.registers.map(n => n === 0 ? 0 : n),
  }]
}

function bindWasm(request: string, slot: number) {
  const bytes = encoder.encode(request)
  const instance = wasm ??= new WebAssembly.Instance(coreWasmModule('components')).exports as Binder
  let rows: ComponentOp[] | string
  let reply: string
  try {
    const at = instance.component_buffer(bytes.length)
    new Uint8Array(instance.memory.buffer, at, bytes.length).set(bytes)
    const length = instance.component_bind(slot)
    reply = decoder.decode(new Uint8Array(instance.memory.buffer, instance.component_result(), length))
    rows = JSON.parse(reply)
  } catch (e) {
    wasm = undefined
    owners.fill(undefined)
    throw e
  }
  if (typeof rows === 'string') throw Error(rows)
  return { rows, reply }
}

function bindSdkLogic(schema: ParamSchema, logic: PartComponent, params: Record<string, ParamValue>, tags: string[]) {
  const request = JSON.stringify({ definition: { params: schema }, logic, params })
  if (lastSdk?.request === request) return withPorts(lastSdk.program, lastSdk.ports)

  // The first read determines each input's slot. Compare the compiler's
  // ordered ports, including feedback, only after checking the edited rule.
  const compiled = bindWasm(request, 0)
  const program = oneLogic(compiled.rows)
  // Even an unused scalar can alias an array cell and conflict with its type.
  const layout = JSON.stringify({
    definition: { params: Object.fromEntries(tags.map(k => [k, schema[k]])), program: portDeclaration(program) },
    params: Object.fromEntries(tags.map(k => [k, params[k]])),
  })
  let ports: Ports, portUnits: number
  if (lastSdk?.layout === layout) {
    ports = lastSdk.ports
    portUnits = lastSdk.portUnits
  } else {
    const bound = bindWasm(layout, 0)
    ports = oneLogic(bound.rows)
    portUnits = bound.reply.length
  }
  if (request.length + compiled.reply.length + layout.length + portUnits <= MAX_BINDING_UNITS)
    lastSdk = { request, program, layout, ports, portUnits }
  return withPorts(program, ports)
}

export function compileComponents(def: PartDefinition, params: Record<string, ParamValue>, key: (name: string) => string): ComponentOp[] | undefined {
  const entry = slots.get(def)
  const cached = entry && owners[entry.slot] === entry ? entry : undefined
  let tags = cached?.tags
  let definition
  let slot = cached?.slot
  const script = oipDeclaration(def)
  const portOnly = script?.program && !script.bindings?.length && !def.components ? script.program : undefined
  if (!tags) {
    const components = hostCopy(def.components)
    if (components === undefined && !script?.program) return
    if (components !== undefined) {
      if (!Array.isArray(components) || !components.length) throw Error('components must be a nonempty array')
      if (def.step || def.react || def.init) throw Error('components cannot be combined with step, react or init')
    }
    const schema = hostCopy(def.params) ?? {}
    tags = Object.keys(schema).filter(name => schema[name]?.type === 'tag')
    definition = { params: schema, components, joints: hostCopy(def.joints), lamps: hostCopy(def.lamps),
      grippers: hostCopy(def.grippers),
      ...(script && { servos: hostCopy(def.servos),
        magazines: components?.flatMap(c => 'magazine' in c ? [c.magazine] : []) }),
      bindings: script?.bindings,
      program: portOnly ? portDeclaration(portOnly) : script?.program }
  }
  const resolved = { ...params }
  for (const name of tags) {
    const value = params[name]
    if (typeof value === 'string') resolved[name] = key(value)
  }
  // Keep small components on one Wasm call. Mixed parts need validation
  // across all writers and local feedback in the same placement.
  if (!script && definition?.components?.length === 1 && definition.components[0]?.kind === 'logic' &&
    tags.some(k => (definition.params[k]?.length ?? 0) >= MIN_SDK_ARRAY_LENGTH)) {
    return bindSdkLogic(definition.params, definition.components[0], resolved, tags)
  }
  const request = JSON.stringify({ definition, params: resolved })
  if (definition) {
    if (portOnly && lastLayout?.request === request) return withPorts(portOnly, lastLayout.ports)
    if (!portOnly && lastBinding?.request === request) return JSON.parse(lastBinding.reply)
  }
  if (slot === undefined) {
    // Slot 0 is scratch space for SDK declarations.
    slot = script ? (next = next % 63 + 1) : 0
    owners[slot] = undefined
  }
  const { rows, reply } = bindWasm(request, slot)
  if (!cached && script) {
    const bound = { slot, tags }
    owners[slot] = bound
    slots.set(def, bound)
  }
  const retain = definition && reply.length >= 65536 && request.length + reply.length <= MAX_BINDING_UNITS
  if (portOnly) {
    const ports = oneLogic(rows)
    if (retain) lastLayout = { request, ports }
    return withPorts(portOnly, ports)
  }
  if (retain) lastBinding = { request, reply }
  return rows
}
