/// <reference types="vite/client" />
import { shippedBehavior } from './shippedParts.node'
import { expect, it } from 'vitest'
import { SCENE_VERSION, type SceneJSON, type SdkPart } from '../core/types'
import { buildPackage, type PackageManifest } from './buildPackage'
import { LocalPlcLink } from '../plc/link/plcLink'
import { projectSpec } from './beltProject'
import { linked, linkedReview } from './fixtures/linkedWorld'
import { nativePorts } from './nativePlcPlan'
import type { MainToWorker } from './protocol'
import { guidedLayout } from './guidedLayout'
import { nativeGuided } from './nativeGuided'
import { useWebWorld } from './physicsSignature'

const rigs = import.meta.glob('../../examples/parts/{box,roller-conveyor,diffuse-sensor,push-button}/rig.json', { eager: true, import: 'default' })
const packages = Object.entries(rigs).map(([file, manifest]) =>
  buildPackage(manifest as PackageManifest, shippedBehavior(file.split('/').at(-2)!)))

function project(boxes: number[]) {
  const scene: SceneJSON = { version: SCENE_VERSION, packages, parts: [
    { type: 'part', packageId: 'oip.roller-conveyor', id: 'lane', position: [0, 0.75, 0], rotationY: 0,
      params: { length: 6, width: 0.6, speed: 1, fpmUnits: false, leftGuard: false, rightGuard: false } },
    { type: 'part', packageId: 'oip.diffuse-sensor', id: 'eye', position: [0, 0.75, -0.5], rotationY: 0,
      params: { mode: 'diffuse', maxRange: 2, enableComms: true, tag: 'Seen' } },
    ...boxes.map((x, i): SdkPart => ({ type: 'part', packageId: 'oip.box', id: 'box' + i,
      position: [x, 0.85, 0], rotationY: 0, params: { length: 0.2, width: 0.2, height: 0.2 } })),
  ] }
  return { scene }
}

it.each([
  { source: 'PLC', startup: true }, { source: 'PLC', startup: false },
  { source: 'external link', startup: true }, { source: 'external link', startup: false },
])('replays step-zero sensor ownership ($source, startup=$startup)', async ({ source, startup }) => {
  const { scene } = project([])
  const program = 'VAR_OUTPUT Seen : BOOL; END_VAR Seen := TRUE;'
  const local = source === 'PLC'
  const commands: MainToWorker[] = [
    { type: 'setDrivenTags', tags: ['Seen'] },
    local ? { type: 'runProgram', nativePorts: nativePorts([new LocalPlcLink(program)]),
      runs: [{ controller: null, source: program, periodSec: 0.01 }] }
      : { type: 'setTags', tags: { Seen: true } },
  ]
  const run = await linked(scene, startup ? commands : [])
  if (!startup) for (const command of commands) await run.session.command(command)
  const frame = await run.step(100, 1)
  if (local) expect(frame.plc?.outputs).toEqual({ Seen: true })
  expect(run.frames.records.tags?.eye?.Seen).toBeUndefined()
  expect(run.transfers).toBe(0)
  expect(run.legacy).toEqual([])
  const log = await run.readRun(2)
  expect(log.physics).toBe(startup ? 'rust' : 'industrial')
  const review = await linkedReview()
  const sample = await review({ log, seek: { time: 1, variables: local ? ['Seen'] : [] } })
  expect(sample.worldHash).toBe(log.checks[0]!.world)
  if (local) {
    expect(sample.plcHash).toBe(log.checks[0]!.plc)
    expect(sample.states[0].plc.variables).toEqual({ Seen: true })
  }
})

it.each(['attach', 'rebind'])('transfers a guided eye to PLC control on %s and replays the change', async mode => {
  const { scene } = project([])
  const run = await linked(scene)
  await run.step(100, 1)
  expect(run.frames.records.tags?.eye?.Seen).toBe(false)
  const source = mode === 'attach'
    ? 'VAR_OUTPUT Seen : BOOL; END_VAR Seen := TRUE;'
    : 'VAR Seen : BOOL; END_VAR Seen := TRUE;'
  const wired = { inputs: [], outputs: [] }
  const link = new LocalPlcLink(source, wired)
  await run.session.command({
    type: 'runProgram', nativePorts: nativePorts([link]), runs: [{ controller: null, source, periodSec: 0.01, wired }],
  })
  if (mode === 'rebind') {
    await run.session.command({ type: 'rebindProgram', wired: { inputs: [], outputs: ['Seen'] } })
  }
  const frame = await run.step(100, 2)
  expect(frame.plc?.outputs).toEqual({ Seen: true })
  expect(run.frames.records.tags?.eye?.Seen).toBeUndefined()
  expect(run.transfers).toBe(0)
  expect(run.legacy).toEqual([])
  const log = await run.readRun(3)
  const review = await linkedReview()
  for (const [i, time] of [2, 1, 2].entries()) {
    const sample = await review({ ...(i === 0 && { log }), seek: { time, variables: time === 2 ? ['Seen'] : [] } })
    expect(sample).toMatchObject({ worldHash: log.checks[time - 1]!.world, plcHash: log.checks[time - 1]!.plc })
    if (time === 2) expect(sample.states[0].plc.variables).toEqual({ Seen: true })
  }
})

it('preserves the compiler image and authored order through the desktop protocol', () => {
  const line = project([-1, 0, 1])
  const original = guidedLayout(projectSpec(line))
  const plan = nativeGuided(line, 120, null)!
  const copy: typeof plan = JSON.parse(JSON.stringify(plan))
  expect(copy.parts.map(p => p.id)).toEqual(['lane', 'eye'])
  expect(copy.guided.spec.authored.map(p => p.id)).toEqual(['box0', 'box1', 'box2'])
  expect(copy.guided.products.keys).toHaveLength(3)
  expect(copy.guided.layout.eyeLane).toEqual([...original.eyeLane])
  expect(copy.guided.layout.order?.poses).toEqual(original.order && [...original.order.poses])
  const bytes = new Uint32Array(copy.guided.layout.initial)
  expect(new Uint8Array(bytes.buffer)).toEqual(new Uint8Array(original.initial.buffer))
})

it('preserves soft parents for event ownership without adding their transforms', () => {
  const line = project([-1])
  const flat = nativeGuided(line, 60, null)!
  line.scene.parts[0]!.parent = 'group'
  line.scene.parts[1]!.parent = 'lane'
  line.scene.parts.push({ type: 'group', id: 'group', position: [10, 0, 4], rotationY: Math.PI, params: {} })
  expect(nativeGuided(line, 60, null)).toEqual({
    ...flat, parents: { lane: 'group', eye: 'lane' }, partNames: { ...flat.partNames, group: 'Group' },
  })
  expect(useWebWorld(new URLSearchParams(), line.scene, false)).toBe(true)
})

it('retains sensor and panel bindings on empty conveyors without shipping behavior source', () => {
  const line = project([])
  line.scene.parts.push({ type: 'part', packageId: 'oip.push-button', id: 'start', position: [0, 0, 2],
    rotationY: 0, params: { tag: 'Start', enableComms: true } })
  const plan = nativeGuided(line, 60, null)!
  expect(plan.guided.outputs.names).toEqual(['Start', 'Seen'])
  expect(plan.guided.layout.feeds).toHaveLength(0)
  expect(plan.guided.spec.controls[0]).toMatchObject({ id: 'start', kind: 'button', output: 'Start' })
  expect(JSON.stringify(plan)).not.toContain('definePart(')
  expect(JSON.stringify(plan)).not.toContain('controller button;')
})

it('declines a project-local replacement of a verified implementation', () => {
  const line = project([])
  line.scene.packages = packages.map(pkg => pkg.id === 'oip.roller-conveyor'
    ? { ...pkg, behavior: 'definePart({ step(ctx) {} })' } : pkg)
  expect(nativeGuided(line, 60, null)).toBeUndefined()
})

it('declines a modified rig even with an unchanged OIP Script drive', () => {
  const line = project([])
  line.scene.packages = packages.map(pkg => pkg.id === 'oip.roller-conveyor' && pkg.geometry.kind === 'rig'
    ? { ...pkg, geometry: { ...pkg.geometry, links: pkg.geometry.links.map(link =>
        link.conveys ? { ...link, friction: 0.123 } : link) } } : pkg)
  expect(() => projectSpec(line)).toThrow('Unsupported or modified project package oip.roller-conveyor')
  expect(nativeGuided(line, 60, null)).toBeUndefined()
})
