import { describe, expect, it } from 'vitest'
import { defaultBuilding, emptyScene } from '../core/scene/scene'
import type { PartPackage } from '../core/parts/partPackage'
import { projectModule, type ProjectModule } from '../core/project/projectModule'
import { sha256HexOfBytes } from '../core/sha256'
import { memoryTable } from '../core/watchTable'
import { LocalPlcLink } from '../plc/link/plcLink'
import { fixtureManifest, fixtureModule } from '../plc/moduleFixture'
import { moduleOf } from '../plc/moduleManifest'
import { hostModule } from '../plc/moduleWire'
import { nativePorts } from './nativePlcPlan'
import type { SdkPart } from '../core/types/parts'
import { CargoWireDecoder } from './cargoWire'
import { panelWiring } from './fixtures/panelWiring'
import { FrameWireDecoder } from './frameWire'
import { NativeWorldSession } from './nativeWorldSession'
import type { MainToWorker, WorkerToMain } from './protocol'

function packet(header: object, poses: number[] = []) {
  const bytes = new TextEncoder().encode(JSON.stringify(header))
  const data = new Uint8Array(4 + bytes.length + 4 * poses.length)
  new DataView(data.buffer).setUint32(0, bytes.length, true)
  data.set(bytes, 4)
  data.set(new Uint8Array(new Float32Array(poses).buffer), 4 + bytes.length)
  return data
}

function setup(available = true, guided = false, pending: (MainToWorker & { done?: number })[] = [], bind = false, editable = false) {
  const opened: (boolean | 'close')[] = []
  const legacy: MainToWorker[] = []
  const sent: unknown[] = []
  const posted: WorkerToMain[] = []
  const log = { inputs: [{ step: 3, input: { type: 'usePart', partId: 'button' } }], end: 5, checks: [], finalWorld: 23 }
  const transfer = { finalPlc: -68, breakpointChanges: [{ step: 1, config: { kinds: [], stallSeconds: 3,
    conditions: [{ id: 'at', hold: 0, test: { type: 'time', seconds: 1 } }] } }] }
  let frozen: unknown
  let preparations = 0
  const modules = { count: 0 }
  const session = new NativeWorldSession({
    async open(world) { opened.push(world) },
    async close() { opened.push('close') },
    async prepareModules() { modules.count++ },
    async prepare(start, commands) {
      preparations++
      return new TextEncoder().encode(JSON.stringify({
        type: 'init', plan: { version: 1 }, commands, recordInputs: !!start.recordInputs,
      }))
    },
    async initialize(bytes) { await this.world(JSON.parse(new TextDecoder().decode(bytes))) },
    async legacy(message) { legacy.push(message) },
    async world(message) {
      sent.push(message)
      const { type, seq } = message as { type: string; seq: number }
      if (type === 'compile' && bind) {
        expect(session.receive(packet({ type: 'needsPlan' }))).toBe(true)
      } else if (type === 'init' || type === 'compile') {
        const ready = available ? { type: 'ready', guided, editable, operable: ['button'], plc: true, watchInstance: 'Line.',
          writableScalars: [['OUT', 0], ['WORDA', 32], ['TICKET', 64], ['%IX0.3', 0]],
          magazines: [['a', 'front'], ['a', 'rear'], ['b', 'front']],
          writableArrays: [['LINE.SAMPLES', -3, 9999, 32]] } : { type: 'unsupported' }
        expect(session.receive(packet(ready))).toBe(available)
      }
      if (type === 'endCapture') frozen = { ...log, end: 4, cutoff: 'disabled' }
      if (type === 'handoff' || type === 'readRun') {
        session.receive(packet({ type: 'runLog', log, seq, frozen, pending, ...(type === 'handoff' && transfer) }))
      }
    },
    post(message) { posted.push(structuredClone(message)) },
  })
  const start: MainToWorker = { type: 'start', scene: emptyScene(), hz: 120, deferStepping: true, recordInputs: true }
  return { start, opened, modules, sent, legacy, posted, log, transfer, session, get preparations() { return preparations },
    send: (msg: MainToWorker) => session.command(msg) }
}

describe('native editor simulation', () => {
  const authored: PartPackage = { id: 'oip.box', name: 'Custom', format: 7, params: {},
    behavior: 'oip Custom { passive; }', geometry: { kind: 'rig', links: [], joints: [] } }
  const placed: SdkPart = { id: 'a', type: 'part', packageId: authored.id, position: [0, 0, 0], rotationY: 0, params: {} }

  it('forwards active controller wiring and output ownership changes to the Rust session', async () => {
    const run = setup()
    await run.send({ ...run.start, deferStepping: false })
    const rebind = { type: 'rebindProgram' as const, controller: 'Cell',
      wired: { inputs: ['Eye'], outputs: ['Samples[9999]'] } }
    const driven = { type: 'setDrivenTags' as const, tags: ['Cell::Samples[9999]'] }
    await run.send(rebind)
    await run.send(driven)
    expect(run.sent.slice(-2)).toEqual([rebind, driven])
    expect(run.legacy).toEqual([])
  })

  it.each(['early', 'invalid', 'unsupported'])('keeps the complete deferred batch on %s PLC commands', async reason => {
    const run = setup(reason === 'invalid')
    const program: MainToWorker = { type: 'runProgram',
      runs: [{ controller: null, source: 'source', wired: { inputs: [], outputs: [] } }] }
    const write: MainToWorker = { type: 'writePlcVars', values: { 'Missing[9999]': -7 } }
    const pending: MainToWorker[] = [
      ...(reason === 'early' ? [write, program] : [program, write]),
      { type: 'setScanPeriod', periodSec: reason === 'invalid' ? 0 : 0.002 },
      { type: 'resetScanTimes' },
    ]
    await run.send(run.start)
    for (const cmd of pending) await run.send(cmd)
    await run.send({ type: 'beginStepping' })
    if (reason === 'invalid') expect(run.sent).toEqual([])
    else expect(run.sent).toEqual([expect.objectContaining({ type: 'compile', commands: pending })])
    expect(run.legacy.slice(1)).toEqual([...pending, { type: 'beginStepping' }])
  })

  it('waits for a delayed attachment before validating a signed array force', async () => {
    const run = setup()
    await run.send({ ...run.start, deferStepping: false })
    await run.send({ type: 'runProgram', runs: [{ controller: null, source: 'replacement' }] })
    const force: MainToWorker = { type: 'setForces', forces: { 'points[-3].31': true } }
    const pending = run.send(force)
    expect(run.sent.at(-1)).toMatchObject({ type: 'runProgram' })
    run.session.receive(packet({ type: 'plcCapabilities', plc: true, writableArrays: [['POINTS', -3, 9999, 32]] }))
    await pending
    expect(run.sent.at(-1)).toEqual(force)
    expect(run.legacy).toEqual([])
  })

  it('keeps late commands and a queued reattach on the same world after a PLC fault', async () => {
    const run = setup()
    await run.send({ ...run.start, deferStepping: false })
    const fault = { type: 'plcFault', message: 'division by zero', line: 2, col: 6, offset: 35 }
    run.session.receive(packet(fault))
    expect(run.posted.at(-1)).toEqual(fault)
    const stale: MainToWorker = { type: 'writePlcVars', values: { gone: 2 } }
    await run.send(stale)
    expect(run.sent.at(-1)).toEqual(stale)
    await run.send({ type: 'runProgram', runs: [{ controller: null, source: 'replacement' }] })
    const write: MainToWorker = { type: 'writePlcVars', values: { next: 18 } }
    const pending = run.send(write)
    run.session.receive(packet({ type: 'plcCapabilities', plc: true, writableScalars: [['NEXT', 32]] }))
    await pending
    expect(run.sent.at(-1)).toEqual(write)
    expect(run.legacy).toEqual([])
  })

  it('uses the final attachment when a stop and replacement both precede a rebind', async () => {
    const run = setup()
    await run.send({ ...run.start, deferStepping: false })
    await run.send({ type: 'stopProgram' })
    await run.send({ type: 'runProgram', runs: [{ controller: null, source: 'replacement' }] })
    const rebind: MainToWorker = { type: 'rebindProgram', wired: { inputs: ['Eye'], outputs: ['Act'] } }
    const pending = run.send(rebind)
    run.session.receive(packet({ type: 'plcCapabilities', plc: false }))
    await Promise.resolve()
    expect(run.sent.at(-1)).toMatchObject({ type: 'runProgram' })
    run.session.receive(packet({ type: 'plcCapabilities', plc: true, writableScalars: [['ACT', 0]] }))
    await pending
    const write: MainToWorker = { type: 'writePlcVars', values: { Act: true } }
    await run.send(write)
    expect(run.sent.slice(-2)).toEqual([rebind, write])
    expect(run.legacy).toEqual([])
  })

  it('does not send a removed variable to the replacement program', async () => {
    const run = setup()
    await run.send({ ...run.start, deferStepping: false })
    await run.send({ type: 'runProgram', runs: [{ controller: null, source: 'replacement' }] })
    const action: MainToWorker = { type: 'forceTag', name: 'out', value: true }
    const pending = run.send(action)
    run.session.receive(packet({ type: 'plcCapabilities', plc: true, writableScalars: [['NEW', 0]] }))
    await pending
    expect(run.sent).not.toContainEqual(action)
    expect(run.legacy).toContainEqual(action)
  })

  it('resumes a waiting rebind once when the attachment requires the script host', async () => {
    const program: MainToWorker = { type: 'runProgram', runs: [{ controller: null, source: 'replacement' }] }
    const run = setup(true, false, [program])
    await run.send({ ...run.start, deferStepping: false })
    await run.send(program)
    const rebind: MainToWorker = { type: 'rebindProgram', wired: { inputs: [], outputs: ['Run'] } }
    const pending = run.send(rebind)
    run.session.receive(packet({ type: 'requiresHost' }))
    await pending
    await run.session.transfer()
    expect(run.legacy.slice(-3)).toEqual([program, rebind, { type: 'beginStepping' }])
    expect(run.opened).toEqual([true, 'close', false])
  })

  it('rejects a waiting PLC command when the native stream closes', async () => {
    const run = setup()
    await run.send({ ...run.start, deferStepping: false })
    await run.send({ type: 'runProgram', runs: [{ controller: null, source: 'replacement' }] })
    const pending = run.send({ type: 'setScanPeriod', periodSec: 0.02 })
    run.session.fail(Error('Native stream closed'))
    await expect(pending).rejects.toThrow('Native stream closed')
  })

  it('delivers a deferred magazine request and replaces the link table with live rig edits', async () => {
    const run = setup(true, false, [], false, true)
    const pkg: PartPackage = { ...authored, geometry: { kind: 'rig', joints: [], links: [
      { name: 'front', shape: { kind: 'frame' }, offset: [0, 0, 0],
        grip: { zone: { size: [0.2, 0.1, 0.2] } }, array: { copies: 2, step: [0, 0.5, 0], posable: true },
        magazine: { part: 'oip.box', out: 'down', travel: 0.5 } },
    ] } }
    const scene = { ...emptyScene(), parts: [placed], packages: [pkg] }
    const dispense = { type: 'dispense', partId: 'a', link: 'front' } as const
    await run.send({ ...run.start, scene })
    await run.send(dispense)
    await run.send({ type: 'beginStepping' })
    expect(run.sent.at(-1)).toMatchObject({ type: 'compile', commands: [dispense] })
    await run.send(dispense)
    await run.send({ ...dispense, link: 'rear' })
    expect(run.sent.slice(-2)).toEqual([dispense, { ...dispense, link: 'rear' }])
    run.session.receive(packet({ type: 'frame', count: 0, stepStats: { steps: 1 }, simTime: 1 / 120,
      ids: [], kinds: [], caps: [], partIds: [], colors: [], halfExtents: [],
      operable: [], magazines: [['b', 'front']] }))
    expect(run.posted.at(-1)).not.toHaveProperty('magazines')
    await run.send({ ...dispense, partId: 'b' })
    expect(run.sent.at(-1)).toEqual({ ...dispense, partId: 'b' })
    expect(run.legacy).toEqual([])
    await run.send(dispense)
    expect(run.sent.at(-1)).toMatchObject({ type: 'handoff' })
    expect(run.legacy).toContainEqual(dispense)
  })

  it('checks the initial package for a deferred press, then trusts the live device table', async () => {
    const { scene } = panelWiring()
    const press = { type: 'usePart', partId: 'panel' } as const
    const run = setup()
    await run.send({ ...run.start, scene })
    await run.send(press)
    await run.send({ type: 'beginStepping' })
    expect(run.sent).toMatchObject([{ type: 'compile', commands: [press] }])
    expect(run.legacy).toEqual([])
    // The ready response lists only "button". The initial package is stale.
    await run.send(press)
    expect(run.sent.at(-1)).toMatchObject({ type: 'handoff' })
    expect(run.legacy).toContainEqual(press)
    for (const unsupported of [{ ...press, link: 'cap' }, { ...press, partId: 'reader' }, { ...press, partId: 'missing' }]) {
      const fallback = setup()
      await fallback.send({ ...fallback.start, scene })
      await fallback.send(unsupported)
      await fallback.send({ type: 'beginStepping' })
      expect(fallback.opened).toEqual([false])
      expect(fallback.legacy).toContainEqual(unsupported)
    }
  })

  it('keeps named hand-device inputs on the script host even for an operable part', async () => {
    const run = setup()
    await run.send({ ...run.start, deferStepping: false })
    const use = { type: 'usePart', partId: 'button', link: 'front' } as const
    await run.send(use)
    expect(run.sent.at(-1)).toMatchObject({ type: 'handoff' })
    expect(run.legacy).toContainEqual(use)
  })

  it('compiles a warehouse without a package array directly', async () => {
    const run = setup()
    const scene = { ...emptyScene(), parts: [defaultBuilding()] }
    await run.send({ ...run.start, scene, deferStepping: false })
    expect(run.sent).toMatchObject([{ type: 'compile', scene: { ...scene, packages: [] } }])
    expect(run.preparations).toBe(0)
  })

  it('requests a bound plan when a placement has no package library', async () => {
    const run = setup()
    await run.send({ ...run.start, scene: { ...emptyScene(), parts: [placed] }, deferStepping: false })
    expect(run.sent).toMatchObject([{ type: 'init', plan: { version: 1 } }])
    expect(run.preparations).toBe(1)
  })

  it('registers only new IDs until a reload or a fresh run replaces the library', async () => {
    const run = setup(true, false, [], false, true)
    const scene = { ...emptyScene(), parts: [placed], packages: [authored] }
    const play = { ...run.start, scene, deferStepping: false }
    await run.send(play)
    expect(run.sent.at(-1)).toMatchObject({ type: 'compile', scene: { sources: [{ behavior: authored.behavior }] } })
    const second = { ...authored, id: 'local.extra' }
    const packages = [authored, second]
    await run.send({ type: 'updatePatch', changes: [], packages })
    expect(run.sent.at(-1)).toMatchObject({ nativeSignatures: [{ id: second.id }] })
    const stale = { ...authored, behavior: 'oip Older { passive; }' }
    await run.send({ type: 'update', scene: { ...scene, packages: [stale, second] } })
    expect(run.sent.at(-1)).not.toHaveProperty('nativeSignatures')
    const refresh = { type: 'update' as const, scene: { ...scene, packages: [stale] }, syncPackages: true }
    await run.send(refresh)
    expect(run.legacy).toContainEqual(refresh)
    await run.send({ ...play, scene: refresh.scene })
    expect(run.sent.at(-1)).toMatchObject({ type: 'compile', scene: { sources: [{ behavior: stale.behavior }] } })
    await run.send({ type: 'updatePatch', changes: [], packages: [stale, second] })
    expect(run.sent.at(-1)).toMatchObject({ nativeSignatures: [{ id: second.id }] })
    expect(run.preparations).toBe(0)
  })

  it('sends callbacks straight to the script worker', async () => {
    const script = { ...authored, behavior: 'export function step() {}' }
    const scene = { ...emptyScene(), parts: [placed], packages: [script] }
    const callback = setup()
    await callback.send({ ...callback.start, deferStepping: false, scene })
    expect(callback.opened).toEqual([false])
    expect(callback.preparations).toBe(0)
    expect(callback.legacy[0]).toMatchObject({ type: 'start', compatibilityReason: 'javascript' })
  })

  it('sends a controller module to the world as its project file has it, and back to the script worker as it was', async () => {
    const wasm = fixtureModule()
    const module = moduleOf(projectModule('line', wasm, fixtureManifest(sha256HexOfBytes(wasm))))
    const { start, send, sent, legacy, modules } = setup()
    const scene = { ...emptyScene(), parts: [placed], packages: [authored] }
    await send({ ...start, scene })
    await send({ type: 'runProgram', runs: [{ controller: null, source: '', module }] })
    await send({ type: 'beginStepping' })
    const compiled = sent[0] as { commands: { runs: { module: ProjectModule }[] }[] }
    const carried = compiled.commands.find(c => c.runs)!.runs[0]!.module
    expect(carried).toMatchObject({ sha256: module.manifest.module, manifest: module.given })
    expect(hostModule(carried)).toEqual(module)
    expect(modules.count).toBe(1)
    expect(legacy).toEqual([])
  })

  it('routes compact OIP edits through the world and keeps JavaScript reloads on the script worker', async () => {
    const { start, send, legacy, sent } = setup()
    const scene = { ...emptyScene(), parts: [placed], packages: [authored] }
    await send({ ...start, scene, deferStepping: false })
    const edit = { type: 'reloadPackage', pkg: { id: authored.id, behavior: '// source\noip Custom { passive; }' } } as const
    await send(edit)
    expect(sent.at(-1)).toEqual(edit)
    expect(legacy).toEqual([])
    const js = { ...edit, pkg: { id: authored.id, behavior: 'definePart({})' } }
    await send(js)
    expect(sent.at(-1)).toMatchObject({ type: 'handoff' })
    expect(legacy[0]).toMatchObject({ type: 'start', scene, nativeLayoutId: 2 })
    expect(legacy.at(-2)).toEqual(js)
  })

  it('decodes indexed watch bytes after motion and surfaces, publishing the layout once per attachment', async () => {
    const { start, session, send, sent, posted } = setup()
    const source = 'VAR samples: ARRAY [1..5000] OF INT; END_VAR samples[5000] := samples[5000] + 1;'
    const link = new LocalPlcLink(source)
    const program: MainToWorker = { type: 'runProgram', runs: [{ controller: null, source }], nativePorts: nativePorts([link]) }
    await send({ ...start, scene: { ...start.scene, packages: [] } })
    await send(program)
    await send({ type: 'beginStepping' })
    expect(sent[0]).toMatchObject({ ports: { watchSize: link.watchPlan()!.memory.byteLength } })
    expect(sent[0]).not.toHaveProperty('ports.watchLayout')
    const publish = () => {
      link.step({}, 0.01)
      const memory = new Uint8Array(link.watchPlan()!.memory)
      const head = packet({ type: 'frame', count: 1, stepStats: { steps: 1 }, simTime: 0.1, plc: { scansRun: 1 },
        ids: [7], kinds: [0], caps: [1], partIds: ['a'], colors: [1, 0, 0], halfExtents: [1, 1, 1],
        surfaces: [[7, 3]], watchBytesLength: memory.byteLength }, [1, 2, 3, 0, 0, 0, 1, 3, 2, 1])
      const bytes = new Uint8Array(head.byteLength + memory.byteLength)
      bytes.set(head)
      bytes.set(memory, head.length)
      session.receive(bytes)
      const msg = posted.at(-1)!
      if (msg.type !== 'frame' || !msg.plc?.watchBytes) throw Error('Missing watch bytes')
      expect(msg.deformations?.[0]?.positions).toEqual(new Float32Array([3, 2, 1]))
      return msg.plc
    }
    const first = publish(), next = publish()
    expect(first.watchKeys).toBe(next.watchKeys)
    expect(next.watchLayout).toBeUndefined()
    expect(memoryTable(first.watchLayout!, first.watchBytes!)['samples[5000]']).toBe(1)
    expect(memoryTable(first.watchLayout!, next.watchBytes!)['samples[5000]']).toBe(2)
    await send(program)
    session.receive(packet({ type: 'plcCapabilities', plc: true }))
    const attached = publish()
    expect(attached.watchKeys).not.toBe(first.watchKeys)
    expect(attached.watchLayout).toEqual(first.watchLayout)
  })

  it('accepts external ownership and values before the first native step', async () => {
    const { start, opened, send, sent } = setup()
    const driven = { type: 'setDrivenTags' as const, tags: ['Remote::Motor'] }
    const image = { type: 'setTags' as const, tags: { 'Remote::Motor': false } }
    await send(start)
    await send(driven)
    await send(image)
    await send({ type: 'beginStepping' })
    expect(sent[0]).toMatchObject({ commands: [driven, image] })
    expect(opened).toEqual([true])
  })

  it('keeps all flow breakpoint kinds, conditions, zones, and ignore rules on the native worker', async () => {
    const { start, opened, send, sent } = setup()
    const breakpoints = { kinds: ['tipped' as const, 'lost' as const], stallSeconds: 3, zones: [{ part: 'p', link: 'mouth' }],
      ignored: [{ kind: 'tipped' as const }, { kind: 'flicker' as const, part: 'eye2' }],
      repeats: [{ kind: 'flicker' as const, part: 'eye1', link: 'lens', logOnly: true }],
      conditions: [{ id: 'v', hold: 0, test: { type: 'rise' as const, key: 'Input' } }] }
    await send({ ...start, breakpoints })
    await send({ type: 'beginStepping' })
    expect(sent[0]).toMatchObject({ commands: [{ type: 'flowBreakpoints', config: breakpoints }] })
    await send({ type: 'flowBreakpoints', config: { kinds: ['inside', 'through', 'dropped', 'flicker', 'stalled', 'failed'], stallSeconds: 3 } })
    expect(opened).toEqual([true])
  })

  it('sends the current port names once without binding in JavaScript or recording the side data', async () => {
    const run = setup()
    const { start, opened, sent, send } = run
    const ports = { inputs: ['Push'], outputs: ['Run'], aliases: { Push: 'Main.Push' } }
    const program = { type: 'runProgram' as const, runs: [{ controller: null, source: 'program' }] }
    const scene = { ...start.scene, packages: [] }
    await send({ ...start, scene })
    await send({ ...program, nativePorts: ports })
    await send({ type: 'beginStepping' })
    expect(run.preparations).toBe(0)
    expect(opened).toEqual([true])
    const recorded = { type: 'runProgram', runs: [{ ...program.runs[0], wired: { inputs: [], outputs: [] } }] }
    expect(sent).toEqual([{ type: 'compile', scene, hz: start.hz, commands: [recorded], ports, recordInputs: true, compactIo: true }])
    expect(program.runs[0]).not.toHaveProperty('wired')
  })

  it('binds edits in the sandbox on the same pipe before any step runs', async () => {
    const run = setup(true, false, [], true)
    const { start, opened, sent, send, posted } = run
    await send({ ...start, scene: { ...start.scene, packages: [] } })
    await send({ type: 'setPaused', paused: true })
    await send({ type: 'beginStepping' })
    expect(run.preparations).toBe(1)
    expect(opened).toEqual([true])
    expect(sent).toMatchObject([{ type: 'compile' }, { type: 'init', commands: [{ type: 'setPaused', paused: true }] }])
    expect(posted).toMatchObject([{ type: 'ready', nativeWorld: true }])
  })

  it('keeps promotion and dragging in Rust while preserving the recording scene', async () => {
    const { start, opened, session, posted, send, sent, legacy } = setup()
    await send({ ...start, deferStepping: false })
    const product: SdkPart = {
      id: 'live', type: 'part', packageId: 'oip.box', position: [1, 2, 3], rotationY: 0, params: {},
    }
    await send({ type: 'adopt', bodyId: 7, partId: product.id })
    await send({ type: 'update', scene: { ...start.scene, parts: [product] } })
    const moved: SdkPart = { ...product, position: [2, 2, 3] }
    await send({ type: 'moveBody', partId: moved.id, position: moved.position, rotation: null })
    await send({ type: 'updatePatch', changes: [[0, moved]] })
    expect(opened).toEqual([true])
    expect(sent.at(-1)).toMatchObject({ type: 'updatePatch' })
    session.receive(packet({ type: 'frame', count: 1, stepStats: { steps: 3 }, simTime: 0.05, sceneRevision: 2,
      operable: ['button', 'gate1'],
      ids: [7], kinds: [0], caps: [1], partIds: ['live'], colors: [1, 0, 0], halfExtents: [1, 1, 1],
    }, [2, 2, 3, 0, 0, 0, 1]))
    expect(posted.at(-1)).toMatchObject({ rigLayout: 3 })
    await send({ type: 'usePart', partId: 'gate1' })
    expect(opened).toEqual([true])
    expect(sent.at(-1)).toEqual({ type: 'usePart', partId: 'gate1' })
    await send({ type: 'updatePatch', changes: [[0, { ...moved, packageId: 'other' }]] })
    expect(opened).toEqual([true, 'close', false])
    expect(legacy[0]).toMatchObject({ nativeLayoutId: 3, scene: { parts: [] } })
  })

  it('keeps live body controls and field updates on the native contact world', async () => {
    const { opened, send, start, sent } = setup()
    await send({ ...start, deferStepping: false })
    const inputs: MainToWorker[] = [
      { type: 'setTags', tags: { Run: true } }, { type: 'setDrivenTags', tags: ['Run'] },
      { type: 'moveBody', partId: 'box', position: [1, 0, 2], rotation: null },
      { type: 'freezeBody', partId: 'box', frozen: true },
      { type: 'grabBody', bodyId: 1 }, { type: 'releaseBody', bodyId: 1 },
    ]
    for (const input of inputs) await send(input)
    expect(opened).toEqual([true])
    expect(sent.slice(1)).toEqual(inputs)
  })

  it('preserves guided recordings when a manual grab needs general physics', async () => {
    const { start, send, legacy, posted } = setup(true, true)
    await send({ ...start, deferStepping: false })
    await send({ type: 'readRun', seq: 5 })
    expect(posted.at(-1)).toMatchObject({ log: { physics: 'industrial' } })
    await send({ type: 'grabBody', bodyId: 1 })
    expect(legacy[0]).toMatchObject({ nativeResume: { guided: true } })
  })

  it('asks the guided scene host to switch solvers for a grab before falling back', async () => {
    const { start, send, session, sent, opened } = setup(true, true)
    await send({ ...start, deferStepping: false })
    session.receive(packet({ type: 'worldCapabilities', editable: true }))
    await send({ type: 'grabBody', bodyId: 1 })
    expect(sent.at(-1)).toEqual({ type: 'grabBody', bodyId: 1 })
    expect(opened).toEqual([true])
  })

  it('unlocks contact controls after an in-process guided transfer while keeping industrial replay metadata', async () => {
    const { start, send, session, sent, opened, posted, legacy } = setup(true, true)
    await send({ ...start, deferStepping: false })
    expect(session.receive(packet({ type: 'worldCapabilities', guided: false }))).toBe(true)
    await send({ type: 'grabBody', bodyId: 1 })
    expect(opened).toEqual([true])
    expect(sent.at(-1)).toEqual({ type: 'grabBody', bodyId: 1 })
    await send({ type: 'readRun', seq: 6 })
    expect(posted.at(-1)).toMatchObject({ log: { physics: 'industrial' } })
    await send({ type: 'reloadPackage', pkg: { format: 4, id: 'p', name: 'P', params: {}, visual: { boxes: [] } } as never })
    expect(legacy[0]).toMatchObject({ nativeResume: { guided: true } })
  })

  it('resumes the remainder of a guided batch and credits its completed steps only once', async () => {
    const { start, send, session, legacy } = setup(true, true, [
      { type: 'step', seq: 31, steps: 102, done: 18 },
    ])
    await send({ ...start, deferStepping: false })
    await send({ type: 'setPaused', paused: true })
    await session.transfer()
    expect(legacy[0]).toMatchObject({ nativeResume: { guided: true, paused: true } })
    expect(legacy.at(-2)).toMatchObject({ type: 'step', seq: 31, steps: 102 })
    expect(session.countTransferredSteps(31, 102)).toBe(120)
    expect(session.countTransferredSteps(31, 1)).toBe(1)
  })

  it('binds only after the program arrives, sends inputs in order and keeps recordings after stop', async () => {
    const { start, opened, sent, posted, send, log } = setup()
    const initial: MainToWorker[] = [
      { type: 'recordWatch', names: [], epoch: 32 }, { type: 'setTimeScale', scale: 2 },
      { type: 'setDrivenTags', tags: ['out'] },
      { type: 'runProgram', runs: [{ source: 'program', controller: null, wired: { inputs: [], outputs: [] } }] },
    ]
    await send(start)
    for (const cmd of initial) await send(cmd)
    expect(opened).toEqual([])
    await send({ type: 'beginStepping' })
    expect(opened).toEqual([true])
    expect(sent).toEqual([{ type: 'compile', scene: { ...start.scene, packages: [] }, hz: start.hz, commands: initial, recordInputs: true, compactIo: true }])
    expect(posted[0]).toMatchObject({ type: 'ready', nativeWorld: true })
    const actions: MainToWorker[] = [
      { type: 'setPaused', paused: true }, { type: 'step', steps: 3 }, { type: 'usePart', partId: 'button' },
      { type: 'forceTag', name: 'out', value: true }, { type: 'setForces', forces: { out: false } },
      { type: 'setForces', forces: {} }, { type: 'controlMachinePlc', name: 'A', action: 'stop' },
      { type: 'setPaused', paused: false }, { type: 'stop' },
    ]
    for (const cmd of actions) await send(cmd)
    expect(sent.slice(1)).toEqual(actions)
    await send({ type: 'readRun', seq: 17 })
    expect(posted.at(-1)).toEqual({ type: 'runLog', seq: 17, log: { ...log, scene: start.scene, hz: 120, physics: 'rust' } })
    const { port1, port2 } = new MessageChannel()
    const reply = new Promise<unknown>(resolve => { port1.onmessage = event => resolve(event.data) })
    await send({ type: 'sendRun', port: port2 })
    expect(await reply).toEqual({ log: { ...log, scene: start.scene, hz: 120, physics: 'rust' } })
    port1.close()
    await send({ ...start, deferStepping: false })
    expect(opened).toEqual([true, 'close', true])
  })

  it('uses the Rust scalar table for exact holds, word bits and direct BOOL addresses between attachments', async () => {
    const { start, legacy, send, sent, session } = setup()
    const attach: MainToWorker = { type: 'runProgram', runs: [{ controller: null, source: 'source' }] }
    const held: MainToWorker = { type: 'setForces', forces: { Ticket: '18446744073709551615', 'WordA.7': true } }
    await send(start)
    await send(attach)
    await send(held)
    await send({ type: 'beginStepping' })
    expect(sent[0]).toMatchObject({ type: 'compile', commands: [attach, held] })
    const live: MainToWorker[] = [
      held, { type: 'setForces', forces: {} },
      { type: 'forceTag', name: '%ix0.3', value: true },
      { type: 'forceTag', name: 'wordA.31', value: true },
      { type: 'writePlcVars', values: { 'ticket.63': false, 'worda.0': true } },
    ]
    for (const command of live) await send(command)
    expect(sent.slice(1)).toEqual(live)
    await send(attach)
    const force: MainToWorker = { type: 'setForces', forces: {
      'station.serial': '-9223372036854775808', 'east::inbox.15': true, 'timer.pv': '+9007199254740993',
    } }
    const pending = send(force)
    expect(sent.at(-1)).toMatchObject(attach)
    session.receive(packet({ type: 'plcCapabilities', plc: true, writableScalars: [
      ['STATION.SERIAL', 64], ['EAST::INBOX', 16], ['TIMER.PV', 'widePin'],
    ] }))
    await pending
    expect(sent.at(-1)).toEqual(force)
    expect(legacy).toEqual([])
    await send(held)
    expect(sent.at(-1)).toMatchObject({ type: 'handoff' })
    expect(legacy).toContainEqual(held)
  })

  it.each<MainToWorker>([
    { type: 'setForces', forces: { 'WordA.32': true } },
    { type: 'forceTag', name: 'WordA.1.0', value: false },
    { type: 'writePlcVars', values: { 'Ticket.64': true } },
    { type: 'setForces', forces: { Ticket: 2 ** 53 } },
    { type: 'writePlcVars', values: { Ticket: 1.25 } },
    { type: 'setForces', forces: { Ticket: '1e9' } },
    { type: 'setForces', forces: { 'Counter.PV.0': true } },
    { type: 'setForces', forces: { 'Label': '123' } },
    { type: 'forceTag', name: 'Label.0', value: true },
    { type: 'setForces', forces: { 'Missing': 0 } },
  ])('preserves the entire unsupported scalar command for diagnosis: %o', async action => {
    const { start, send, sent, session, legacy } = setup()
    await send({ ...start, deferStepping: false })
    session.receive(packet({ type: 'plcCapabilities', plc: true, writableScalars: [
      ['WORDA', 32], ['TICKET', 64], ['COUNTER.PV', 'widePin'], ['LABEL', 'text'],
    ] }))
    await send(action)
    expect(sent.at(-1)).toMatchObject({ type: 'handoff' })
    expect(legacy).toContainEqual(action)
  })

  it('shares long-time write and hold access between scalars, columns and nested fields', async () => {
    const { start, send, sent, session } = setup()
    await send({ ...start, deferStepping: false })
    session.receive(packet({
      type: 'plcCapabilities', plc: true, writableScalars: [['DELAY', 'longTime']],
      writableArrays: [['LAPS', -3, 9999, 'longTime'], ['HISTORY[].MOMENTS[]', -3, 9999, { access: 'longTime', bounds: [[-1, 0]] }]],
    }))
    const actions: MainToWorker[] = [
      { type: 'writePlcVars', values: { Delay: -1, 'Laps[-3]': '-9223372036854775808', 'History[9999].Moments[-1]': '+9007199254740993' } },
      { type: 'forceTag', name: 'Laps[9999]', value: -9 },
      { type: 'setForces', forces: { 'History[-3].Moments[0]': '1709164800000000001' } },
    ]
    for (const action of actions) await send(action)
    expect(sent.slice(-actions.length)).toEqual(actions)
    await send({ type: 'setForces', forces: { 'Laps[9999].0': true } })
    expect(sent.at(-1)).toMatchObject({ type: 'handoff' })
  })

  it('keeps compact array writes and bit forces on the Rust host and replaces ranges on reattach', async () => {
    const { start, legacy, send, sent, session } = setup()
    const source = `PROGRAM Reader
      VAR Samples : ARRAY[-3..9999] OF DINT; END_VAR
      END_PROGRAM CONFIGURATION C RESOURCE R ON PLC
      TASK T(INTERVAL := T#10ms, PRIORITY := 1);
      PROGRAM Line WITH T : Reader;
      END_RESOURCE END_CONFIGURATION`
    const program: MainToWorker = { type: 'runProgram', runs: [{ controller: null, source }], nativePorts: nativePorts([new LocalPlcLink(source)]) }
    await send(start)
    await send(program)
    await send({ type: 'beginStepping' })
    const actions: MainToWorker[] = [
      { type: 'writePlcVars', values: { 'samples[-3]': 5, 'Line.Samples[9999]': 12 } },
      { type: 'setForces', forces: { 'Samples[9999].31': true } },
    ]
    for (const cmd of actions) await send(cmd)
    expect(sent.slice(-2)).toEqual(actions)
    expect(legacy).toEqual([])
    await send(program)
    session.receive(packet({ type: 'plcCapabilities', plc: true, watchInstance: 'Line.', writableArrays: [
      ['LINE.SAMPLES', -3, 998, 16], ['LINE.CELLS[].DRIVE.COUNT', -3, 9999, 32], ['LINE.CELLS[].LABEL', -3, 9999, 'text'],
      ['LINE.CELLS[].HISTORY[]', -3, 9999, { access: 16, bounds: [[1, 3]] }],
      ['LINE.CELLS[].SAMPLES[,].LABEL', -3, 9999, { access: 'text', bounds: [[-2147483648, -2147483647], [-2, 1]] }],
    ] }))
    await send({ type: 'setForces', forces: { 'Line.Samples[998].15': false } })
    await send({ type: 'writePlcVars', values: { 'Cells[9999].Drive.Count': 8 } })
    await send({ type: 'setForces', forces: { 'Line.Cells[9999].Drive.Count.31': true } })
    await send({ type: 'writePlcVars', values: { 'Cells[-3].Label': 'Ready', 'Line.Cells[9999].Label': 'Paused' } })
    await send({ type: 'forceTag', name: 'Cells[9999].Label', value: 'Running' })
    await send({ type: 'setForces', forces: { 'Cells[0].History[1]': 42, 'Line.Cells[9999].History[3].15': true } })
    await send({ type: 'writePlcVars', values: { 'cells[-3].samples[-2147483648,-2].label': 'OK' } })
    expect(legacy).toEqual([])
    await send({ type: 'writePlcVars', values: { 'Samples[9999]': 5 } })
    expect(sent.at(-1)).toMatchObject({ type: 'handoff' })
  })

  it.each(['Cells[0].16', 'Totals[0].16'])('prefers global widths at an overlapping index (%s)', async invalid => {
    const { start, send, sent, session, legacy } = setup()
    await send({ ...start, deferStepping: false })
    session.receive(packet({ type: 'plcCapabilities', plc: true, watchInstance: 'Line.',
      writableScalars: [['CELLS[0]', 16], ['ALTERNATE', 32]],
      writableArrays: [['LINE.CELLS', 0, 9999, 32], ['TOTALS', -2, 9998, 16], ['LINE.TOTALS', 0, 9999, 32]],
    }))
    const command: MainToWorker = { type: 'setForces', forces: {
      'Cells[0].15': true, 'Line.Cells[0].31': true, 'Cells[9999].31': false, 'Alternate.31': true,
      'Totals[0].15': true, 'Line.Totals[0].31': true, 'Totals[9999].31': true,
    } }
    await send(command)
    expect(sent.at(-1)).toEqual(command)
    expect(legacy).toEqual([])
    await send({ type: 'setForces', forces: { [invalid]: true } })
    expect(sent.at(-1)).toMatchObject({ type: 'handoff' })
  })

  it.each(['Rows[4,0].Values[2]', 'Rows[4,0].Values[-0]', 'Rows[4,0].Values[01]', 'Rows[4,0].Values[+1]',
    'Rows[4][0].Values[1]', 'Rows[4,1].Values[1]', 'Rows[4,0].Values[1].16'])(
    'rejects a malformed or out-of-bounds nested force on %s', async name => {
      const { start, send, sent, session } = setup()
      await send({ ...start, deferStepping: false })
      session.receive(packet({ type: 'plcCapabilities', plc: true,
        writableArrays: [['ROWS[,].VALUES[]', 0, 4, { access: 16, bounds: [[-2, 0], [0, 1]] }]] }))
      await send({ type: 'setForces', forces: { 'Rows[4,0].Values[1].15': true } })
      expect(sent.at(-1)).toMatchObject({ type: 'setForces' })
      await send({ type: 'setForces', forces: { [name]: true } })
      expect(sent.at(-1)).toMatchObject({ type: 'handoff' })
    })

  it.each<MainToWorker>([
    { type: 'writePlcVars', values: { 'Cells[-4].Label': 'Bad' } },
    { type: 'writePlcVars', values: { 'Cells[9999].Label.0': 'Bad' } },
    { type: 'forceTag', name: 'Cells[9999].Label', value: true },
    { type: 'setForces', forces: { 'Cells[9999].Label': 1 } },
    { type: 'setForces', forces: { 'Cells[9999].Label': '12' } },
  ])('keeps invalid text column access off the linked host for %o', async action => {
    const { start, send, sent, session } = setup()
    await send({ ...start, deferStepping: false })
    session.receive(packet({ type: 'plcCapabilities', plc: true, writableScalars: [['CELLS[9999].LABEL', 'text']],
      writableArrays: [['CELLS[].LABEL', -3, 9999, 'text']] }))
    await send(action)
    expect(sent.at(-1)).toMatchObject({ type: 'handoff' })
  })

  it.each<MainToWorker>([
    { type: 'writePlcVars', values: { 'Tickets[9999]': 2 ** 53 } },
    { type: 'writePlcVars', values: { 'Tickets[9999]': '1e3' } },
    { type: 'forceTag', name: 'Tickets[9999].64', value: true },
    { type: 'setForces', forces: { 'Tickets[9999]': 3.5 } },
    { type: 'setForces', forces: { 'Tickets[9999]': '1e3' } },
    { type: 'setForces', forces: { 'Tickets[09999]': 42 } },
    { type: 'setForces', forces: { 'Tickets[-0]': 42 } },
  ])('keeps unsupported compact 64-bit access off the linked host for %o', async action => {
    const { start, send, sent, session } = setup()
    await send({ ...start, deferStepping: false })
    session.receive(packet({ type: 'plcCapabilities', plc: true, writableArrays: [['TICKETS', -2, 9999, 64]] }))
    await send(action)
    expect(sent.at(-1)).toMatchObject({ type: 'handoff' })
  })

  it('requires explicit write access to expanded integers without a binary Watch layout', async () => {
    const { start, send, sent, session } = setup()
    const source = 'VAR Tickets : ARRAY[-2..9999] OF ULINT; END_VAR'
    await send({ ...start, deferStepping: false })
    await send({ type: 'runProgram', runs: [{ controller: null, source }] })
    session.receive(packet({ type: 'plcCapabilities', plc: true, writableScalars: [['TICKETS[9999]', 64]] }))
    const force = { type: 'setForces' as const, forces: { 'tickets[9999]': '18446744073709551615' } }
    await send(force)
    expect(sent.at(-1)).toEqual(force)
    await send({ type: 'setForces', forces: { 'Tickets[9998].63': true } })
    expect(sent.at(-1)).toMatchObject({ type: 'handoff' })
  })

  it('preserves an early recording cutoff while switching for an unsupported write', async () => {
    const { start, legacy, send, sent, log } = setup()
    await send({ ...start, deferStepping: false })
    await send({ type: 'endCapture' })
    const write: MainToWorker = { type: 'writePlcVars', values: { out: 1, detail: 'running' } }
    await send(write)
    expect(sent.at(-1)).toMatchObject({ type: 'handoff' })
    expect(legacy[0]).toMatchObject({ nativeResume: { end: 5, frozen: { ...log, end: 4, cutoff: 'disabled' } } })
    expect(legacy.at(-2)).toEqual(write)
  })

  it('releases a rejected plan and plays the deferred commands exactly once', async () => {
    const { start, opened, legacy, send } = setup(false)
    const pause = { type: 'setPaused', paused: true } as const
    await send(start)
    await send(pause)
    await send({ type: 'beginStepping' })
    expect(opened).toEqual([true, 'close', false])
    expect(legacy).toEqual([{ ...start, nativeLayoutId: 1 }, pause, { type: 'beginStepping' }])
  })

  it('resumes the client layout sequence after discarding an edit during a deferred start', async () => {
    const { start, session, send, posted } = setup()
    await send({ ...start, nativeLayoutId: 1 })
    await send({ type: 'update', scene: emptyScene() })
    await send({ type: 'stop' })
    await send({ ...start, nativeLayoutId: 3, deferStepping: false })
    session.receive(packet({ type: 'frame', count: 0, ids: [], kinds: [], caps: [], partIds: [],
      colors: [], halfExtents: [], stepStats: {}, simTime: 0 }))
    expect(posted.at(-1)).toMatchObject({ type: 'frame', rigLayout: 3 })
  })

  it('cancels preparation on Stop and keeps recording and live traces on the native worker', async () => {
    const { start, opened, send, sent, posted, session } = setup()
    await send(start)
    await send({ type: 'stop' })
    await send({ type: 'beginStepping' })
    expect(opened).toEqual([])
    await send(start)
    const watch = { type: 'recordWatch', names: ['v'], epoch: 2 } as const
    const step = { type: 'step', steps: 10, seq: 1 } as const
    await send({ ...watch, names: [...watch.names] })
    await send({ type: 'setPaused', paused: true })
    await send(step)
    await send({ type: 'beginStepping' })
    const trace: MainToWorker = { type: 'traceTags', names: ['v'], seq: 5, seconds: 1 }
    await send(trace)
    expect(opened).toEqual([true])
    expect(sent).toMatchObject([{ type: 'compile', commands: [watch, { type: 'setPaused', paused: true }, step] }, trace])
    const delta = { type: 'scanChanges', epoch: 2, delta: { from: 0, to: 1, initial: { v: true }, changes: [] } }
    const reply = { type: 'traced', seq: 5, result: { from: 0, to: 1, initial: { v: true }, changes: [], scans: 12 } }
    session.receive(packet(delta))
    session.receive(packet(reply))
    expect(posted.slice(-2)).toEqual([delta, reply])
    const changes = [{ t: 0.01, part: 'lamp', tag: 'Lamp[9999]', value: true }]
    session.receive(packet({ type: 'tagChanges', changes }))
    expect(posted.at(-1)).toMatchObject({ type: 'tagChanges', changes, rigLayout: expect.any(Number) })
  })

  it('restores the exact boundary before editing and preserves the layout and pause revision', async () => {
    const { start, opened, legacy, send, sent, log, transfer } = setup()
    const edit: MainToWorker = { type: 'updatePatch', changes: [] }
    await send(start)
    await send({ type: 'beginStepping' })
    await send({ type: 'setPaused', paused: true })
    await send({ type: 'setTimeScale', scale: 0.5 })
    await send(edit)
    expect(opened).toEqual([true, 'close', false])
    expect(sent.at(-1)).toMatchObject({ type: 'handoff' })
    expect(legacy).toEqual([
      { ...start, nativeLayoutId: 1, nativeResume: {
        inputs: log.inputs, end: log.end, finalWorld: log.finalWorld, ...transfer, paused: true, pauseRevision: 1,
      } }, { type: 'setTimeScale', scale: 0.5 }, edit, { type: 'beginStepping' },
    ])
    await send({ type: 'stop' })
    await send(start)
    await send({ type: 'dispense', partId: 'magazine', link: 'pallet' })
    await send({ type: 'beginStepping' })
    expect(legacy.at(-3)).toMatchObject({ type: 'start', nativeLayoutId: 3 })
  })

  it('rebuilds sparse samples with the existing decoders, keeping old UI frames immutable', async () => {
    const { start, posted, send, session } = setup()
    const columns = new CargoWireDecoder(), records = new FrameWireDecoder()
    await send({ ...start, deferStepping: false })
    const frame = { type: 'frame', count: 2, stepStats: { steps: 1 }, simTime: 0.1, plc: { watch: { out: true } } }
    function sample(header: object, poses?: number[]) {
      session.receive(packet({ ...frame, ...header }, poses))
      const msg = posted.at(-1)!
      if (msg.type !== 'frame') throw Error('Missing UI frame')
      records.accept(msg)
      expect(msg.stepStats.nativeWorld).toBe(true)
      expect(msg.stepStats.runtime).toEqual({ kind: 'native' })
      expect(msg.plc?.watchKeys).toBe(1)
      expect(msg.rigLayout).toBe(1)
      return columns.accept(msg)
    }
    const first = sample({
      ids: [7, 9], kinds: [0, 1], caps: [1, 1], partIds: ['a', 'b'], shapes: ['box', null], loads: [null, 'pallet'],
      shapeRefs: { box: { packageId: 'oip.box', params: { length: 2 } } },
      colors: [1, 0, 0, 0, 1, 0], halfExtents: [1, 2, 3, 1, 2, 3], conveyorSpeeds: { a: 1, b: 1 },
      lamps: { a: { on: false } }, dressings: [{ id: 1 }],
    }, [0, 1, 2, 0, 0, 0, 1, 3, 4, 5, 0, 0, 0, 1])
    const old = records.records.conveyorSpeeds
    const second = sample({
      poseRows: [1], recordPatches: { conveyorSpeeds: { set: { b: 2 } } },
      dressingsPatch: { length: 1, changed: [[0, { id: 2 }]] },
    }, [6, 7, 8, 0, 1, 0, 0])
    const third = sample({ poseRows: [] })
    expect(Array.from(first.positions)).toEqual([0, 1, 2, 3, 4, 5])
    expect(Array.from(second.positions)).toEqual([0, 1, 2, 6, 7, 8])
    expect(Array.from(third.quats)).toEqual([0, 0, 0, 1, 0, 1, 0, 0])
    expect(third.ids).toBe(first.ids)
    expect(third.positions).toBe(second.positions)
    expect(old).toEqual({ a: 1, b: 1 })
    expect(records.records).toMatchObject({ conveyorSpeeds: { a: 1, b: 2 }, lamps: { a: { on: false } } })
    expect(records.dressings).toEqual([{ id: 2 }])
    expect(records.partIds).toEqual(['a', 'b'])
    expect(records.shapes).toEqual(['box', null])
    expect(records.loads).toEqual([null, 'pallet'])
    const refs = records.shapeRefs
    expect(refs.box?.params.length).toBe(2)
    expect(() => sample({ poseRows: [1] }, [1])).toThrow('Invalid native world publication')
    expect(() => sample({ poseRows: [2] }, [0, 0, 0, 0, 0, 0, 1])).toThrow('Invalid native world publication')
    sample({
      ids: [9, 10], kinds: [1, 0], caps: [1, 1], partIds: ['b', 'c'], shapes: [null, 'sampled'],
      shapeRefs: { sampled: { packageId: 'oip.box', params: { length: 4 } } },
      colors: [0, 1, 0, 0, 0, 1], halfExtents: [1, 2, 3, 2, 2, 3],
    }, [6, 7, 8, 0, 1, 0, 0, 2, 3, 4, 0, 0, 0, 1])
    expect(records.shapeRefs).toEqual({ sampled: { packageId: 'oip.box', params: { length: 4 } } })
    expect(refs).toEqual({ box: { packageId: 'oip.box', params: { length: 2 } } })
  })
})
