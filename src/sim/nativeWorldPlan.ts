// The headless build and the desktop worker compile the same static bindings.
// No part steps run while constructing the native world.
import { clearPackages } from '../core/parts/partRegistry'
import { partSandboxActive } from '../core/parts/partSandbox'
import { resolvePartParams } from '../core/parts/partScript'
import type { SceneJSON } from '../core/types'
import { LocalPlcLink } from '../plc/link/plcLink'
import { compiler, installCompiler } from '../plc/rustCompiler'
import initContacts, { type ContactModule } from './contactModule'
import * as behavior from './embeddedBehavior'
import { nativeGuided } from './nativeGuided'
import { sceneMetadata } from './nativeScene'
import { cargoConfig } from './nativeWorldCargo'
import { nativeWorldRig } from './nativeWorldRig'
import { checkCopyDecks, nativeWorldDrives } from './nativeWorldDrives'
import type { MainToWorker, NativePorts } from './protocol'
import { localPrograms, nativePlcRequest, nativePorts } from './nativePlcPlan'
import { deviceProgram } from '../plc/deviceLink'
import { prepareMessageScripts } from './scriptCompiler'
import { SimWorld } from './world'

// Bind the same body words as RigidWorld. Integer fields and f32 sentinels
// must survive the build artifact without decimal conversion.
export function captureLayout(mod: ContactModule) {
  const bodies: { pieces: number; words: number[]; parcel?: [number, number]; bag?: true }[] = [], floors: number[] = []
  const decks: number[][] = [], seams: number[][] = [], stock: number[][] = []
  let ptr = 0, length = 0, count = 0
  const unsupported = () => { throw Error('This layout requires the script-capable simulation host') }
  const module: ContactModule = {
    ...mod,
    scratch(world, n) {
      length = n
      ptr = mod.scratch(world, n)
      return ptr
    },
    add_body(world, pieces) {
      const words = Array.from(new Uint32Array(mod.memory.buffer, ptr, length))
      const id = mod.add_body(world, pieces)
      if (id !== bodies.length + 1) unsupported()
      bodies.push({ pieces, words })
      return id
    },
    floor_body(world, id) {
      floors.push(id)
      mod.floor_body(world, id)
    },
    deck(world, id, base, n) {
      decks.push([id, base, n])
      mod.deck(world, id, base, n)
    },
    seam(world, a, b) {
      if (a) seams.push([a, b])
      else seams.length = 0
      mod.seam(world, a, b)
    },
    cargo_add(world, x, y, z) {
      stock.push([x, y, z])
      return mod.cargo_add(world, x, y, z)
    },
    facets(world, n) {
      count = n
      return mod.facets(world, n)
    },
    add_parcel(world, points, faces) {
      const words = Array.from(new Uint32Array(mod.memory.buffer, ptr, length))
      const id = mod.add_parcel(world, points, faces)
      if (id !== bodies.length + 1) unsupported()
      bodies.push({ pieces: 0, words, parcel: [points, faces] })
      return id
    },
    add_bag(world) {
      const words = Array.from(new Uint32Array(mod.memory.buffer, ptr, length))
      const id = mod.add_bag(world)
      if (id !== bodies.length + 1) unsupported()
      bodies.push({ pieces: 0, words, bag: true })
      return id
    },
    add_joint: unsupported, change: unsupported,
    remove_body: unsupported, cargo_bind: unsupported,
  }
  return { module, finish(world: number | undefined) {
    if (world === undefined) throw Error('No contact world')
    Object.assign(module, mod)
    const offset = mod.facets(world, count)
    const data = new Float64Array(mod.memory.buffer, offset, 16 * count)
    const facets = Array.from({ length: count }, (_, i) => Array.from(data.subarray(i * 16, i * 16 + 16)))
    return { bodies, floors, decks, seams, stock, facets }
  } }
}
type Layout = ReturnType<ReturnType<typeof captureLayout>['finish']>

export function worldBindings(w: SimWorld, project: { scene: SceneJSON }, layout: Layout, plc: unknown) {
  const bindings = w.initialBindings()
  let mountedCopies: Map<number, number> | undefined
  const byId = new Map(project.scene.parts.map(p => [p.id, p]))
  const parts = bindings.behaviors.map(b => {
    if (!b.partId) throw Error('Anonymous part needs the script host')
    const part = byId.get(b.partId)
    const packageId = part?.type === 'part' ? part.packageId : undefined
    const params = resolvePartParams(JSON.parse(behavior.meta(b.handle)), part?.type === 'part' ? part.params : {})
    const kind = behavior.builtinKind(b.handle)
    const device = behavior.deviceSpec(b.handle)
    const drive = behavior.driveSpec(b.handle)
    const entries = b.conveyorEntries ?? (b.entry ? [b.entry] : [])
    if (b.copyDecks?.length) {
      mountedCopies ??= new Map(layout.decks.filter(row => row[2] === 1).map(row => [row[0]!, row[1]!]))
      checkCopyDecks(b, bindings.facets, mountedCopies)
    }
    const slots = entries.map(entry => bindings.facets.slotsFor(entry))
    const beams = bindings.sensors.beamsOf(b.partId)
    const zones = bindings.sensors.zonesOf(b.partId)
    const rig = b.rigIndex === undefined ? undefined : w.contactRigs[b.rigIndex]
    const role = device?.drive?.kind ?? device?.reader?.kind ?? kind ?? ''
    // Only the Rust project compiler binds magazine stock and motion. If it
    // declined a layout, a capture of the grip geometry alone loses both.
    if (rig?.geo.links.some(link => link.magazine) || (!role && !drive && !device?.ops?.length && !device?.feed)) {
      throw Error('Part requires the script host: ' + b.partId + ' (' + packageId + ')')
    }
    return {
      id: b.partId, packageId, params: kind === 'button' ? params : undefined,
      // The cargo plan holds a spawner, and the world takes its role from there.
      kind: kind === 'boxFeed' || kind === 'palletFeed' ? undefined : kind, ops: device?.ops, drive, reader: device?.reader,
      rig: rig && nativeWorldRig(rig, params, role, beams),
      motor: device?.drive && { ...device.drive, clock: undefined },
      pos: b.pos, fwd: b.fwd, slots, beams, zones, deckPlan: nativeWorldDrives(b, entries),
      movingDeck: b.movingDeck,
      loadCells: bindings.loadCells.bindingsOf(b.partId),
      bodies: b.deckBodies?.map(x => x.id) ?? (b.body ? [b.body.id] : []),
    }
  })
  const bodyMap = Object.fromEntries(Array.from(bindings.sources.groups, ([id, group]) => [id, group.bodies.map(b => b.id)]))
  return { version: 1, hz: w.hz, parts, cargo: cargoConfig(bindings, project), layout, plc, bodyMap,
    ...sceneMetadata(project.scene) }
}

type Start = Extract<MainToWorker, { type: 'start' }>

export async function prepareNativeWorld(start: Start, commands: MainToWorker[], ports?: NativePorts, bound?: (ports: NativePorts) => void): Promise<unknown> {
  if (!partSandboxActive()) return null
  clearPackages()
  await prepareMessageScripts(start)
  const programs = commands.filter(c => c.type === 'runProgram')
  let plc: unknown = null
  if (programs.length) {
    const runs = programs[0]!.runs
    if (programs.length !== 1 || !localPrograms(runs)) return null
    if (!ports) {
      // A module's ports come with its program. This would read its empty text.
      if (runs.some(run => run.module)) return null
      if (!compiler()) installCompiler((await import('../plc/rustCompilerWasm')).wasmCompiler())
      const distributed = runs.some(run => run.machinePlc !== undefined)
      ports = nativePorts(runs.map(run => {
        const qualify = (run.machinePlc !== undefined || (distributed && run.controller === null)) && !run.projectAliases
        return new LocalPlcLink(run.device ? deviceProgram(run.source, run.device) : run.source, run.wired, qualify)
      }))
      if (ports) bound?.(ports)
    }
    // The initial port list predates online wiring edits, even at step zero.
    let driven: readonly string[] | undefined
    let attached = false
    for (const command of commands) {
      if (command.type === 'runProgram') attached = true
      if (attached && command.type === 'rebindProgram') break
      if (command.type === 'setDrivenTags') driven = command.tags
    }
    plc = nativePlcRequest(runs, ports, start.hz, driven)
    if (!plc) return null
  }
  const guided = nativeGuided(start, start.hz, plc)
  if (guided) return guided
  const capture = captureLayout(await initContacts())
  const world = new SimWorld(capture.module, start.scene, { hz: start.hz })
  try {
    const layout = capture.finish(world.contactWorldId)
    return worldBindings(world, start, layout, plc)
  } finally {
    world.dispose()
    clearPackages()
  }
}
