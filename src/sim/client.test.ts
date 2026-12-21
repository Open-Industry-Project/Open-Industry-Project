import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BoxFrame } from '../core/frame'
import { nativeLiveOf, nativePublicationOf, PoseCursor } from '../core/cargoChanges'
import { PARCEL_VERTICES } from '../core/parcelMesh'
import type { SceneJSON } from '../core/types'
import type { PartPackage } from '../core/parts/partPackage'
import { defaultBuilding } from '../core/scene/scene'
import { keySetOf, watchNameOf } from '../core/watchKeys'
import { WATCH_KIND } from '../core/watchTable'
import type { SimulationRuntime, WorkerToMain } from './protocol'
import { CargoWireEncoder } from './cargoWire'

// SimClient's half of the frame wire (frameWire.ts): the worker sends partIds / dressings only as far as they
// changed, so the client must decode every frame message, including one it then drops because the sim is not
// running. Otherwise its copies fall behind and a later "kept" frame hands consumers stale ids. These pin that
// ordering in the real class, with the Worker faked.

class FakeWorker {
  static last: FakeWorker | null = null
  onmessage: ((e: MessageEvent<WorkerToMain>) => void) | null = null
  onerror: unknown = null
  messages: unknown[] = []
  constructor() {
    FakeWorker.last = this
  }
  postMessage(message: unknown): void { this.messages.push(message) }
  terminate(): void {}
  addEventListener(): void {}
}

type Wire = Pick<Extract<WorkerToMain, { type: 'frame' }>, 'partIds' | 'partIdsKept' | 'dressings' | 'dressingsPatch' | 'poseRows' | 'deformations' | 'plc'
  | 'tagChanges' | 'breakpoint' | 'replayCut'
  | 'rigLayout' | 'nativePublication' | 'nativeLinks' | 'nativeLayout' | 'nativeLive' | 'paused'>

function frame(n: number, wire: Wire): WorkerToMain {
  return {
    type: 'frame',
    count: n,
    simTime: 0,
    ids: new Uint32Array(n),
    positions: new Float32Array(n * 3),
    quats: new Float32Array(n * 4),
    halfExtents: new Float32Array(n * 3),
    colors: new Float32Array(n * 3),
    kinds: new Uint8Array(n),
    caps: new Uint8Array(n),
    stepStats: {} as never,
    ...wire,
  }
}

async function makeClient() {
  vi.stubGlobal('Worker', FakeWorker)
  const { SimClient } = await import('./client')
  const client = new SimClient()
  const frames: BoxFrame[] = []
  client.onFrame = (f) => frames.push(f)
  client.prewarm() // creates the worker without starting a run
  const deliver = (msg: WorkerToMain) => FakeWorker.last!.onmessage!({ data: msg } as MessageEvent<WorkerToMain>)
  return { client, frames, deliver }
}

const film = { anchor: 1, id: 'film', min: [0, 0, 0] as [number, number, number], max: [1, 1, 1] as [number, number, number], color: [1, 1, 1] as [number, number, number], opacity: 0.4 }

describe('SimClient frame wire', () => {
  afterEach(() => vi.unstubAllGlobals())

  it.each([false, true])('uses Rust with zero devices and leaves controller modules on the script host (%#)', async (building) => {
    vi.stubGlobal('location', { search: '' })
    const { client } = await makeClient()
    const scene: SceneJSON = { version: 4, parts: building ? [defaultBuilding()] : [] }
    try {
      client.start(scene)
      expect(FakeWorker.last!.messages[0]).toEqual({ type: 'connectWeb' })
      expect(client.linkedReplay).toBe(true)
      client.stop()
      vi.stubGlobal('location', { search: '?world=wasm' })
      client.start(scene, 60, { controllerModule: true })
      expect(client.linkedReplay).toBe(false)
    } finally { client.dispose() }
  })

  it('keeps OIP runs together and changes workers for controller modules or sandboxed callbacks', async () => {
    vi.stubGlobal('location', { search: '' })
    const { client } = await makeClient()
    const pkg: PartPackage = { id: 'test.linked', name: 'Test', format: 7, params: {}, behavior: '// note\noip Example { passive; }',
      geometry: { kind: 'rig', links: [], joints: [] } }
    const script = { ...pkg, id: 'test.js', behavior: 'definePart({step() {}})' }
    const scene: SceneJSON = { version: 4, packages: [pkg, script], parts: [
      { id: 'a', type: 'part', packageId: pkg.id, position: [0, 0, 0], rotationY: 0, params: {} },
    ] }
    try {
      client.start(scene)
      const linked = FakeWorker.last!
      expect(linked.messages[0]).toEqual({ type: 'connectWeb' })
      expect(client.linkedReplay).toBe(true)
      client.stop()
      client.start(scene, 60, { controllerModule: true })
      const threaded = FakeWorker.last!
      expect(threaded).not.toBe(linked)
      expect(client.linkedReplay).toBe(false)
      expect(threaded.messages.at(-1)).toMatchObject({ type: 'start', compatibilityReason: 'controller' })
      client.stop()
      client.start({ ...scene, parts: [...scene.parts,
        { id: 'b', type: 'part', packageId: script.id, position: [1, 0, 0], rotationY: 0, params: {} },
      ] })
      expect(FakeWorker.last).toBe(threaded)
      expect(threaded.messages.at(-1)).toMatchObject({ type: 'start', compatibilityReason: 'javascript' })
      client.stop()
      vi.stubGlobal('location', { search: '?world=worker' })
      client.start(scene)
      expect(threaded.messages.at(-1)).toMatchObject({ type: 'start', compatibilityReason: 'diagnostics' })
      client.stop()
      vi.stubGlobal('location', { search: '' })
      client.start(scene)
      expect(FakeWorker.last!.messages[0]).toEqual({ type: 'connectWeb' })
    } finally { client.dispose() }
  })

  it('reports the actual host once per run and again after a live handoff', async () => {
    const { client, deliver } = await makeClient()
    const events: SimulationRuntime[] = []
    client.onRuntimeChange = runtime => events.push(runtime)
    const publish = (runtime: SimulationRuntime, rigLayout: number) => {
      const msg = frame(0, { rigLayout, partIds: [] })
      if (msg.type !== 'frame') throw Error('Missing frame')
      msg.stepStats.runtime = runtime
      deliver(msg)
    }
    const scene: SceneJSON = { version: 4, parts: [] }
    const linked = { kind: 'wasm' } as const
    const handoff = { kind: 'compatibility', reason: 'handoff' } as const
    try {
      client.start(scene)
      publish(linked, 1)
      publish(linked, 1)
      publish(handoff, 1)
      client.stop()
      publish(linked, 1)
      expect(events).toEqual([linked, handoff])
      client.start(scene)
      expect(client.stepStats).toBeNull()
      publish(handoff, 1)
      expect(client.stepStats).toBeNull()
      publish(linked, 2)
      expect(events).toEqual([linked, handoff, linked])
    } finally { client.dispose() }
  })

  it('waits for the first placement of a library variant and keeps its worker registration current afterwards', async () => {
    vi.stubGlobal('location', { search: '' })
    const { client } = await makeClient()
    const pkg: PartPackage = { id: 'user.variant', name: 'Variant', format: 7, params: {},
      behavior: 'oip Variant { passive; }', geometry: { kind: 'rig', links: [], joints: [] } }
    const base: SceneJSON = { version: 4, parts: [
      { id: 'group', type: 'group', position: [0, 0, 0], rotationY: 0, params: {} },
    ] }
    const scene: SceneJSON = { ...base, packages: [pkg], parts: [...base.parts,
      { id: 'a', parent: 'group', type: 'part', packageId: pkg.id, position: [0, 0, 0], rotationY: 0, params: {} },
    ] }
    try {
      client.start(base)
      const messages = FakeWorker.last!.messages
      const count = messages.length
      client.reloadPackage(pkg)
      client.update(base)
      expect(messages).toHaveLength(count)
      client.update(scene)
      expect(messages.slice(count)).toEqual([{ type: 'update', scene }])
      client.update(base)
      const edit = { ...pkg, name: 'Updated' }
      client.reloadPackage(edit)
      expect(messages.at(-1)).toEqual({ type: 'reloadPackage', pkg: edit })
      client.stop()
      client.start(base)
      const restarted = messages.length
      client.reloadPackage(edit)
      expect(messages).toHaveLength(restarted)
    } finally { client.dispose() }
  })

  it('keeps generated cargo and late definitions of placed devices even without embedded packages', async () => {
    const { client } = await makeClient()
    const device: PartPackage = { id: 'test.late', name: 'Late', format: 7, params: {},
      behavior: 'oip Late { passive; }', geometry: { kind: 'rig', links: [], joints: [] } }
    const product: PartPackage = { ...device, id: 'test.product',
      geometry: { kind: 'cargo', cargoKind: 'box', size: { length: 1, width: 1, height: 1 } } }
    const container = { ...device, id: 'test.container', cargo: {} }
    try {
      client.start({ version: 4, parts: [
        { id: 'a', type: 'part', packageId: device.id, position: [0, 0, 0], rotationY: 0, params: {} },
      ] })
      const messages = FakeWorker.last!.messages
      const count = messages.length
      const definitions = [device, product, container]
      for (const pkg of definitions) client.reloadPackage(pkg)
      expect(messages.slice(count)).toEqual(definitions.map(pkg => ({ type: 'reloadPackage', pkg })))
    } finally { client.dispose() }
  })

  it('sends just the script for a behavior edit and keeps the scene patch baseline current', async () => {
    const { client } = await makeClient()
    const base: PartPackage = { id: 'test.edit', name: 'Test', format: 7, params: {}, behavior: 'definePart({})',
      geometry: { kind: 'rig', links: [], joints: [] }, thumbnail: 'a large payload' }
    const scene: SceneJSON = { version: 4, parts: [], packages: [base] }
    try {
      client.start(scene)
      const messages = FakeWorker.last!.messages
      const count = messages.length
      const edit = { ...base, behavior: 'definePart({ react() {} })' }
      client.reloadPackage(edit)
      client.update({ ...scene, packages: [edit] })
      expect(messages.slice(count)).toEqual([{ type: 'reloadPackage', pkg: { id: base.id, behavior: edit.behavior } }])
      const structural = { ...edit, name: 'Different' }
      client.reloadPackage(structural)
      expect(messages.at(-1)).toEqual({ type: 'reloadPackage', pkg: structural })
    } finally { client.stop() }
  })

  it('associates a native publication only with the original live pose columns', async () => {
    const { client, frames, deliver } = await makeClient()
    try {
      client.start({ version: 4, parts: [] })
      deliver(frame(2, { partIds: ['a', 'b'], nativePublication: 1 }))
      const first = frames[0]!
      expect(nativePublicationOf(first)).toBe(1)
      expect(nativePublicationOf({ ...first })).toBeUndefined()
      deliver(frame(2, { partIdsKept: true, nativePublication: 2 }))
      expect(nativePublicationOf(first)).toBeUndefined()
      const second = frames[1]!
      expect(nativePublicationOf(second)).toBe(2)
      second.positions = second.positions.slice()
      expect(nativePublicationOf(second)).toBeUndefined()
      deliver(frame(2, { partIdsKept: true, nativePublication: 3 }))
      expect(nativePublicationOf(frames[2]!)).toBe(3)
      client.stop()
      expect(nativePublicationOf(frames[2]!)).toBeUndefined()
    } finally {
      client.dispose()
    }
  })

  it('follows only the current native layout and pause state across queued frames', async () => {
    const { client, frames, deliver } = await makeClient()
    const scene: SceneJSON = { version: 4, parts: [] }
    const send = (nativePublication: number, wire: Wire = {}) => {
      deliver(frame(0, { partIdsKept: true, rigLayout: 1, nativePublication, nativeLayout: 7, nativeLive: 0, ...wire }))
      return frames.at(-1)!
    }
    try {
      client.start(scene)
      const first = send(7, { partIds: [], partIdsKept: undefined, nativeLinks: { arm: [0, 23] } })
      const links = nativeLiveOf(first)!.links
      expect(links.arm).toEqual([0, 23])
      expect(nativeLiveOf({ ...first })).toBeUndefined()
      const next = send(8)
      expect(nativeLiveOf(first)).toBeUndefined()
      expect(nativeLiveOf(next)?.links).toBe(links)
      expect(nativeLiveOf(next)?.id).toBe(8)
      client.setPaused(true)
      expect(nativeLiveOf(next)).toBeUndefined()
      expect(nativeLiveOf(send(9))).toBeUndefined()
      const held = send(10, { nativeLive: undefined, paused: true })
      expect(nativeLiveOf(held)).toBeUndefined()
      expect(nativePublicationOf(held)).toBe(10)
      client.setPaused(false)
      expect(nativeLiveOf(send(11))).toBeUndefined()
      const resumed = send(12, { nativeLive: 2 })
      expect(nativeLiveOf(resumed)?.links).toBe(links)
      client.update(scene, true)
      expect(nativeLiveOf(resumed)).toBeUndefined()
      expect(nativeLiveOf(send(13, { nativeLive: 2 }))).toBeUndefined()
      expect(nativeLiveOf(send(14, { nativeLive: 2, rigLayout: 2, nativeLayout: 14 }))).toBeUndefined()
      const rebound = send(15, { nativeLive: 2, rigLayout: 2, nativeLayout: 15, nativeLinks: {} })
      expect(nativeLiveOf(rebound)?.links).not.toBe(links)
      expect(nativeLiveOf(rebound)?.id).toBe(15)
      client.stop()
      expect(nativeLiveOf(rebound)).toBeUndefined()
    } finally { client.dispose() }
  })

  it('retains a native layout across motion messages, including unchanged rotation columns', async () => {
    const { client, frames, deliver } = await makeClient()
    const columns = new CargoWireEncoder()
    const layout = new ArrayBuffer(60)
    const cargo: BoxFrame = {
      count: 2, simTime: 0, partIds: ['a', 'b'],
      ids: new Uint32Array(layout, 0, 2),
      colors: new Float32Array(layout, 8, 6),
      halfExtents: new Float32Array(layout, 32, 6),
      kinds: new Uint8Array(layout, 56, 2),
      caps: new Uint8Array(layout, 58, 2),
      positions: new Float32Array(new ArrayBuffer(24)),
      quats: new Float32Array(new ArrayBuffer(32)),
    }
    cargo.ids.set([8, 11])
    const send = (nativePublication: number, wire: Wire) => {
      const message = { type: 'frame', count: 2, simTime: 0, stepStats: {}, nativePublication, ...columns.encode(cargo, true), ...wire }
      deliver(message as unknown as WorkerToMain)
    }
    try {
      client.start({ version: 4, parts: [] })
      send(51, { partIds: ['a', 'b'] })
      cargo.positions = new Float32Array(new ArrayBuffer(24))
      cargo.positions[3] = 7
      send(52, { partIdsKept: true, poseRows: Uint32Array.of(1) })
      const first = frames[0]!, next = frames[1]!
      expect(next.ids.buffer).toBeInstanceOf(ArrayBuffer)
      expect(next.colors.buffer).toBe(next.ids.buffer)
      expect(next.ids).toBe(first.ids)
      expect(next.quats).toBe(first.quats)
      expect(next.partIds).toBe(first.partIds)
      expect(next.positions[3]).toBe(7)
      expect(first.positions[3]).toBe(0)
      expect(nativePublicationOf(next)).toBe(52)
      const cursor = new PoseCursor()
      cursor.read(first)
      expect(cursor.read(next)).toEqual(Uint32Array.of(1))
    } finally {
      client.dispose()
    }
  })

  it('clears cached PLC names when a reused worker repeats a watch number after Stop', async () => {
    const { client, deliver } = await makeClient()
    const scene: SceneJSON = { version: 4, parts: [] }
    const send = (rigLayout: number, watchKeys: number, name: string) => deliver(frame(0, {
      partIds: [], rigLayout, plc: {
        scansRun: 1, overruns: 0, scanTimes: [], watchKeys, watch: { [name]: true },
        inputs: {}, outputs: { [name]: true },
      },
    }))
    try {
      client.start(scene)
      const worker = FakeWorker.last
      send(1, 2, 'First')
      // A reload increments the watch number within the same scene layout.
      send(1, 3, 'Second')
      expect(watchNameOf(client.plcState!.watch, 'second')).toBe('Second')
      client.stop()
      client.start(scene)
      expect(FakeWorker.last).toBe(worker)
      send(1, 3, 'Second')
      expect(client.plcState).toBeNull()
      send(2, 3, 'Third')
      expect(watchNameOf(client.plcState!.watch, 'third')).toBe('Third')
      expect(watchNameOf(client.plcState!.watch, 'second')).toBeNull()
      expect(client.plcState!.outputs).toEqual({ Third: true })
    } finally { client.dispose() }
  })

  it('replaces the text Watch index when a module worker starts with the same Watch number', async () => {
    const { client, deliver } = await makeClient()
    const send = (runtime: SimulationRuntime, image: Pick<NonNullable<Wire['plc']>, 'watch' | 'watchLayout' | 'watchBytes'>) => {
      const msg = frame(0, { partIds: [], rigLayout: 1, plc: {
        scansRun: 1, overruns: 0, scanTimes: [], watchKeys: 1, inputs: {}, outputs: {}, ...image,
      } })
      if (msg.type !== 'frame') throw Error('Missing frame')
      msg.stepStats.runtime = runtime
      deliver(msg)
      return client.plcState!.watch
    }
    try {
      client.start({ version: 4, parts: [] })
      const text = send({ kind: 'wasm' }, { watch: { 'Main.Counted': 5 } })
      expect(watchNameOf(text, 'main.counted')).toBe('Main.Counted')
      const host = { kind: 'compatibility', reason: 'handoff' } as const
      const module = send(host, {
        watchLayout: { keys: ['L1.Count'], addrs: Uint32Array.of(0), kinds: Uint8Array.of(WATCH_KIND.I32) },
        watchBytes: Int32Array.of(12, 0).buffer,
      })
      expect(watchNameOf(module, 'main.counted')).toBeNull()
      expect(watchNameOf(module, 'l1.count')).toBe('L1.Count')
      const next = send(host, { watchBytes: Int32Array.of(15, 0).buffer })
      expect(keySetOf(next)).toBe(keySetOf(module))
      expect(next['L1.Count']).toBe(15)
    } finally { client.dispose() }
  })

  it('operates a machine PLC only in a run and receives its status between watch updates', async () => {
    const { client, deliver } = await makeClient()
    try {
      const messages = FakeWorker.last!.messages
      const before = messages.length
      client.controlMachinePlc('Cell2', 'stop')
      expect(messages).toHaveLength(before)
      client.start({ version: 4, parts: [] })
      client.controlMachinePlc('Cell2', 'disconnect')
      expect(messages.at(-1)).toEqual({ type: 'controlMachinePlc', name: 'Cell2', action: 'disconnect' })
      const status = { name: 'Cell2', state: 'running' as const, connected: false, scans: 8 }
      deliver(frame(0, { partIds: [], plc: { scansRun: 8, overruns: 0, scanTimes: [], machinePlcs: [status] } }))
      expect(client.plcState?.machinePlcs).toEqual([status])
      client.stop()
      expect(client.plcState).toBeNull()
    } finally {
      client.dispose()
    }
  })

  it('acknowledges edits by sequence and cancels an outstanding apply on Stop', async () => {
    const { client, deliver } = await makeClient()
    try {
      client.start({ parts: [] } as unknown as SceneJSON)
      for (const accepted of [true, false]) {
        const pending = client.applyProgram('Count := Count + 2;')
        const request = FakeWorker.last!.messages.at(-1) as { seq: number }
        expect(request).toMatchObject({ type: 'applyProgram', source: 'Count := Count + 2;' })
        deliver({ type: 'programApplied', seq: request.seq, accepted })
        expect(await pending).toBe(accepted)
      }
      const pending = client.applyProgram('')
      client.stop()
      expect(await pending).toBeNull()
    } finally {
      client.dispose()
    }
  })

  it('puts its run state back before the first frame of a rewound world, and sends an edited scene once', async () => {
    const { client, deliver } = await makeClient()
    try {
      const scene = (n: number) => ({ parts: Array.from({ length: n }, (_, i) => ({ id: 'p' + i })) }) as unknown as SceneJSON
      const messages = FakeWorker.last!.messages as { type: string; seq: number }[]
      client.start(scene(1), 60, { deferStepping: true })
      client.beginStepping()
      client.runProgram([{ controller: null, source: '', periodSec: 0.01 } as never])
      client.setForces({ A: true })
      client.interventions.accept([{ type: 'usePart', part: 'p0', t: 0.4 }, { type: 'usePart', part: 'p1', t: 0.9 }])
      expect(client.programChanges).toBe(1)
      for (const edited of [false, true]) {
        const pending = client.rewind(30, { world: 7, plc: null }, ['box'])
        const { seq } = messages.at(-1)!
        expect(messages.at(-1)).toMatchObject({ type: 'rewind', step: 30, world: 7, plc: null, run: ['box'] })
        const sent = messages.length
        client.onRewound = (to, sync) => {
          expect(to.step).toBe(30)
          // The store's own reaction to the restored scene is not an edit of the world.
          client.update(scene(2))
          expect(messages).toHaveLength(sent)
          sync()
        }
        deliver({ type: 'rewound', seq, accepted: true, step: 30, programs: 0, forces: { B: 2 }, frozen: [], cargo: [],
          facts: [], edited, packages: [] })
        expect(await pending).toMatchObject({ accepted: true })
        expect(messages.slice(sent)).toEqual(edited ? [{ type: 'update', scene: scene(2) }] : [])
      }
      expect(client.programChanges).toBe(0)
      expect(client.forces).toEqual({ B: 2 })
      expect(client.interventions.all().map(n => n.t)).toEqual([0.4])
    } finally {
      client.dispose()
    }
  })

  it('accepts mesh-only movement and clears a parcel when it returns to rigid motion', async () => {
    const { client, frames, deliver } = await makeClient()
    client.start({ parts: [] } as unknown as SceneJSON)
    const positions = new Float32Array(PARCEL_VERTICES * 3)
    const deformations = [{ id: 0, positions }]
    deliver(structuredClone(frame(1, { partIds: ['p'], deformations })))
    positions[4] = 3
    deliver(structuredClone(frame(1, { partIdsKept: true, poseRows: new Uint32Array(), deformations })))
    deliver(frame(1, { partIdsKept: true }))
    expect(frames.map(f => f.deformations?.[0]?.positions[4])).toEqual([0, 3, undefined])
    client.dispose()
  })

  it('keeps shared cargo columns across a dropped frame and a pose-only update', async () => {
    const { client, frames, deliver } = await makeClient()
    const ids = new Uint32Array(new SharedArrayBuffer(4))
    ids[0] = 42
    const layout = { ids, halfExtents: new Float32Array(3), colors: new Float32Array(3),
      kinds: new Uint8Array(1), caps: new Uint8Array(1) }
    const shared = { type: 'frame', shared: true, count: 1, simTime: 0, stepStats: {} as never } as const
    const poses = { positions: new Float32Array(3), quats: new Float32Array(4) }
    deliver({ ...shared, layout, poses, partIds: ['a'] })
    client.start({ parts: [] } as unknown as SceneJSON)
    deliver({ ...shared, partIdsKept: true })
    deliver({ ...shared, partIdsKept: true, poses: { ...poses, positions: Float32Array.of(1, 2, 3) } })
    expect(frames[1]!.ids).toBe(frames[0]!.ids)
    expect(frames[1]!.ids[0]).toBe(42)
    expect(frames[1]!.positions[0]).toBe(1)
    expect(frames[0]!.positions[0]).toBe(0)
    client.dispose()
  })

  it('bridges one skipped pose update only while owners stay the same', async () => {
    const { client, frames, deliver } = await makeClient()
    client.start({ parts: [] } as unknown as SceneJSON)
    const cursor = new PoseCursor()
    const next = () => cursor.read(frames[frames.length - 1]!)
    deliver(frame(2, { partIds: ['a', 'b'] }))
    expect(next()).toBeUndefined()
    const update = frame(2, { partIdsKept: true, poseRows: Uint32Array.of(1) })
    deliver(update)
    expect(next()).toEqual(Uint32Array.of(1))
    deliver(update)
    deliver(update)
    expect(next()).toEqual(Uint32Array.of(1))
    deliver(update)
    deliver(update)
    deliver(update)
    expect(next()).toBeUndefined()
    deliver(frame(2, { partIds: ['b', 'a'], poseRows: new Uint32Array() }))
    expect(next()).toBeUndefined()
  })

  it('decodes a frame it drops while stopped, so the next "kept" frame carries the right ids', async () => {
    const { client, frames, deliver } = await makeClient()
    deliver(frame(2, { partIds: ['a', 'b'] })) // arrives while not running: dropped, but must still be decoded
    expect(frames).toHaveLength(0)
    client.start({ parts: [] } as unknown as SceneJSON)
    deliver(frame(2, { partIdsKept: true }))
    expect(frames).toHaveLength(1)
    expect(frames[0]!.partIds).toEqual(['a', 'b'])
  })

  it('keeps the previous recording replies but rejects its queued frames after Play', async () => {
    vi.stubGlobal('location', { search: '?world=wasm' })
    const { client, frames, deliver } = await makeClient()
    const scene: SceneJSON = { version: 4, parts: [] }
    const worker = FakeWorker.last!
    const tags = client.onTagChanges = vi.fn()
    const pause = client.onBreakpoint = vi.fn()
    try {
      client.start(scene)
      client.update(scene, true)
      const trace = client.traceTags(['a'], 5)
      const traceSeq = (worker.messages.at(-1) as { seq: number }).seq
      client.stop()
      const tagChanges = [{ t: 1, tag: 'a', value: true }]
      deliver(frame(1, { rigLayout: 2, partIds: ['old'], tagChanges }))
      expect(tags).toHaveBeenCalledOnce()
      const recording = client.readRun()
      const logSeq = (worker.messages.at(-1) as { seq: number }).seq
      client.start(scene)
      expect(FakeWorker.last).toBe(worker)
      expect(worker.messages.at(-1)).toMatchObject({ type: 'start', nativeLayoutId: 3 })
      client.update(scene, true)
      deliver({ type: 'tagChanges', rigLayout: 2, changes: tagChanges })
      deliver(frame(1, { rigLayout: 2, partIds: ['old'], tagChanges, replayCut: { reason: 'budget', t: 1 },
        breakpoint: { kind: 'zone', zoneKey: 'k', t: 1, part: 'p', link: 'l', cargo: 1, at: [0, 0, 0] } }))
      expect(frames).toHaveLength(0)
      expect(tags).toHaveBeenCalledOnce()
      expect(client.replayCut).toBeNull()
      expect(pause).not.toHaveBeenCalled()
      // A frame sent before this run's edit still carries valid history.
      deliver({ type: 'tagChanges', rigLayout: 3, changes: tagChanges })
      deliver(frame(1, { rigLayout: 3, partIds: ['new'], tagChanges }))
      deliver(frame(1, { rigLayout: 4, partIdsKept: true }))
      expect(tags).toHaveBeenCalledTimes(3)
      expect(frames.map(f => f.partIds)).toEqual([['new'], ['new']])
      deliver({ type: 'traced', seq: traceSeq, result: { error: 'interrupted' } })
      deliver({ type: 'runLog', seq: logSeq, log: { physics: 'rust', scene, hz: 60, inputs: [], checks: [], end: 7, finalWorld: 32 } })
      expect(await trace).toEqual({ error: 'interrupted' })
      expect(await recording).toMatchObject({ end: 7, finalWorld: 32 })
    } finally { client.dispose() }
  })

  it('re-attaches ids and patched dressings to every frame handed on', async () => {
    const { client, frames, deliver } = await makeClient()
    client.start({ parts: [] } as unknown as SceneJSON)
    deliver(frame(1, { partIds: ['p'], dressings: [film] }))
    deliver(frame(1, { partIdsKept: true, dressingsPatch: { length: 1, changed: [[0, { ...film, opacity: 0.9 }]] } }))
    deliver(frame(1, { partIdsKept: true, dressingsPatch: { length: 1, changed: [] } }))
    deliver(frame(1, { partIdsKept: true })) // no dressings at all: the load was unwrapped
    expect(frames.map((f) => f.partIds)).toEqual([['p'], ['p'], ['p'], ['p']])
    expect(frames.map((f) => f.dressings?.[0]?.opacity)).toEqual([0.4, 0.9, 0.9, undefined])
  })
})


// The hang watchdog (SimClient.armWatchdog) ends a worker that shows no sign of life: no frame, no tick of the shared
// loop counter, no 'alive'. A paused loop sends no frames, so the counter (or 'alive') is what keeps a paused run.
describe('hang watchdog', () => {
  async function setup(shared: boolean, deferStepping = false) {
    vi.stubGlobal('crossOriginIsolated', shared)
    const { client, deliver } = await makeClient()
    const beacon = FakeWorker.last!.messages.find((m) => (m as { type?: string }).type === 'beacon') as { progress: SharedArrayBuffer } | undefined
    const progress = beacon ? new Int32Array(beacon.progress) : null
    vi.useFakeTimers()
    const hangs: (string | null)[] = []
    client.onHang = (p) => hangs.push(p)
    client.start({ version: 4, parts: [] }, 60, { deferStepping })
    // a second of the worker's step loop: it ticks the counter, or (paused, nothing shared) sends 'alive' once
    const second = (alive: boolean, paused = true) => {
      if (alive && progress) Atomics.add(progress, 0, 125)
      if (alive && !progress && paused) deliver({ type: 'alive' })
      vi.advanceTimersByTime(1000)
    }
    const seconds = (n: number, alive: boolean) => {
      for (let i = 0; i < n; i++) second(alive)
    }
    const done = () => {
      client.dispose()
      vi.useRealTimers()
      vi.restoreAllMocks()
      vi.unstubAllGlobals()
    }
    return { client, deliver, progress, hangs, seconds, done }
  }

  it('keeps a run the user paused for a minute', async () => {
    const { client, deliver, hangs, seconds, done } = await setup(true)
    try {
      deliver(frame(1, { partIds: ['p'] }))
      client.setPaused(true)
      seconds(60, true)
      expect(client.running).toBe(true)
      expect(hangs).toEqual([])
    } finally {
      done()
    }
  })

  it('ends a worker that gets stuck while paused', async () => {
    const { client, deliver, hangs, seconds, done } = await setup(true)
    try {
      deliver(frame(1, { partIds: ['p'] }))
      client.setPaused(true)
      seconds(5, true)
      seconds(11, false) // a paused step's part code never returns: no ticks, no frames
      expect(client.running).toBe(false)
      expect(hangs).toHaveLength(1)
    } finally {
      done()
    }
  })

  it('ends a worker that gets stuck while running, after 10 s and not before', async () => {
    const { client, deliver, hangs, seconds, done } = await setup(true)
    try {
      deliver(frame(1, { partIds: ['p'] }))
      seconds(9, false)
      expect(client.running).toBe(true)
      seconds(2, false)
      expect(client.running).toBe(false)
      expect(hangs).toHaveLength(1)
    } finally {
      done()
    }
  })

  it('keeps a live paused worker when the first check after a restore runs 60 s late', async () => {
    const { client, deliver, progress, hangs, done } = await setup(true)
    try {
      deliver(frame(1, { partIds: ['p'] }))
      client.setPaused(true) // the user paused, then minimized the window
      vi.stubGlobal('document', { visibilityState: 'hidden' })
      vi.advanceTimersByTime(1000) // one hidden check restarts the clock
      // the page's timer is then held for a minute while the worker's loop keeps ticking
      Atomics.add(progress!, 0, 7500)
      const late = performance.now() + 60_000
      vi.spyOn(performance, 'now').mockImplementation(() => late)
      vi.stubGlobal('document', { visibilityState: 'visible' })
      vi.advanceTimersByTime(1000) // the late check runs on restore, before any visibility handler
      expect(client.running).toBe(true)
      expect(hangs).toEqual([])
    } finally {
      done()
    }
  })

  it('allows 30 s for the first frame, while the world builds and the loop has not started', async () => {
    const { client, hangs, seconds, done } = await setup(true)
    try {
      seconds(25, false)
      expect(client.running).toBe(true)
      seconds(6, false)
      expect(client.running).toBe(false)
      expect(hangs).toHaveLength(1)
    } finally {
      done()
    }
  })

  it('times a deferred start from the release of stepping and still catches a stalled worker', async () => {
    const { client, hangs, seconds, done } = await setup(false, true)
    try {
      seconds(45, false)
      expect(client.running).toBe(true)
      client.beginStepping()
      seconds(25, false)
      expect(hangs).toEqual([])
      client.beginStepping()
      seconds(6, false)
      expect(hangs).toHaveLength(1)
      expect(client.running).toBe(false)
    } finally { done() }
  })

  it("without shared memory, keeps a paused run on the worker's 'alive' messages", async () => {
    const { client, deliver, progress, hangs, seconds, done } = await setup(false)
    try {
      expect(progress).toBeNull()
      deliver(frame(1, { partIds: ['p'] }))
      client.setPaused(true)
      seconds(60, true)
      expect(client.running).toBe(true)
      expect(hangs).toEqual([])
    } finally {
      done()
    }
  })

  it('without shared memory, ends a paused worker that goes silent', async () => {
    const { client, deliver, hangs, seconds, done } = await setup(false)
    try {
      deliver(frame(1, { partIds: ['p'] }))
      client.setPaused(true)
      seconds(5, true)
      seconds(11, false)
      expect(client.running).toBe(false)
      expect(hangs).toHaveLength(1)
    } finally {
      done()
    }
  })
})

describe('a magazine request made while stopped (dispense)', () => {
  const sent = () => FakeWorker.last!.messages.map((m) => (m as { type?: string }).type).filter((t) => t === 'start' || t === 'dispense')
  const done = (client: { dispose(): void }) => {
    client.dispose()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }

  it('follows the start message of a run that starts within three seconds, once', async () => {
    const { client } = await makeClient()
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000)
    try {
      client.dispense('m', 'mag')
      expect(sent()).toEqual([])
      now.mockReturnValue(3900)
      client.start({ parts: [] } as unknown as SceneJSON)
      expect(sent()).toEqual(['start', 'dispense'])
      expect(FakeWorker.last!.messages.find((m) => (m as { type?: string }).type === 'dispense')).toEqual({ type: 'dispense', partId: 'm', link: 'mag' })
      // the next run does not get it again, and a request during a run goes at once
      client.stop()
      client.start({ parts: [] } as unknown as SceneJSON)
      expect(sent()).toEqual(['start', 'dispense', 'start'])
      client.dispense('m', 'mag')
      expect(sent()).toEqual(['start', 'dispense', 'start', 'dispense'])
    } finally {
      done(client)
    }
  })

  it('is dropped when the run starts later than that', async () => {
    const { client } = await makeClient()
    const now = vi.spyOn(performance, 'now').mockReturnValue(1000)
    try {
      client.dispense('m', 'mag')
      now.mockReturnValue(4100)
      client.start({ parts: [] } as unknown as SceneJSON)
      expect(sent()).toEqual(['start'])
    } finally {
      done(client)
    }
  })
})
