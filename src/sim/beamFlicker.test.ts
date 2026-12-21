/// <reference types="vite/client" />
import { shippedBehavior } from './shippedParts.node'
import { expect, it } from 'vitest'
import { FLICKER_GAP } from '../core/flow/flowFacts'
import { SCENE_VERSION, type SceneJSON, type SdkPart } from '../core/types'
import { buildPackage, type PackageManifest } from './buildPackage'
import initContacts from './contactModule'
import { SimulationEngine } from './engine'
import { factoryPlan } from './factoryPhysics'
import { replayInto } from './replayRun'
import { SimWorld } from './world'

const contacts = await initContacts()
const rigs = import.meta.glob('../../examples/parts/{box,roller-conveyor,diffuse-sensor,light-curtain}/rig.json', { eager: true, import: 'default' })
const packages = Object.entries(rigs).map(([file, manifest]) =>
  buildPackage(manifest as PackageManifest, shippedBehavior(file.split('/').at(-2)!)))

// The photo eye and light curtain cross the belt at the same station.
function line(speed: number, starts: number[], mutingLampTag = ''): SceneJSON {
  const boxes = starts.map((x, i): SdkPart => ({
    type: 'part', packageId: 'oip.box', id: 'box' + i, position: [x, 0.85, 0], rotationY: 0,
    params: { length: 0.2, width: 0.2, height: 0.2 },
  }))
  return { version: SCENE_VERSION, packages, parts: [
    { type: 'part', packageId: 'oip.roller-conveyor', id: 'lane', position: [0, 0.75, 0], rotationY: 0,
      params: { length: 6, width: 0.6, speed, fpmUnits: false, leftGuard: false, rightGuard: false } },
    { type: 'part', packageId: 'oip.diffuse-sensor', id: 'eye', position: [0, 0.75, -0.5], rotationY: 0,
      params: { mode: 'diffuse', maxRange: 2, enableComms: true, tag: 'Seen' } },
    { type: 'part', packageId: 'oip.light-curtain', id: 'curtain', position: [0, 0, 0], rotationY: -Math.PI / 2,
      params: { width: 1.4, fieldBottom: 0.31, fieldHeight: 0.9, enableComms: true, tag: 'Clear', mutingLampTag } },
    ...boxes,
  ] }
}

const flickers = (w: SimWorld) => w.flowFactsOf().facts.filter(f => f.kind === 'flicker')

it('samples both edges of a moving case before travel and holds the PLC image until its next scan', () => {
  // At 0.06 m/s the case reaches belt speed on the first step and moves 1 mm per step.
  // The ends are 100 mm from the centre, so steps 6 through 205 start in the beam.
  const scene = line(0.06, [-0.1045], 'Detected')
  const physicsPlan = factoryPlan({ scene })
  expect(physicsPlan).toBeDefined()
  const run = new SimulationEngine(contacts, scene, { hz: 60, physicsPlan })
  try {
    const source = `VAR_INPUT Seen, Clear : BOOL; END_VAR
VAR_OUTPUT Detected : BOOL; END_VAR
Detected := Seen AND NOT Clear;`
    run.input({ type: 'runProgram', runs: [{ controller: null, source, periodSec: 0.05 }] })
    for (let step = 1; step <= 210; step++) {
      run.step()
      const frame = run.world.frame()
      const blocked = step >= 6 && step <= 205
      const at = 'step ' + step
      expect(frame.positions[0], at).toBeCloseTo(-0.1045 + step * 0.001, 5)
      expect(frame.beamHits?.eye?.lens?.hit, at).toBe(blocked)
      expect(frame.beamHits?.curtain?.beams?.hit, at).toBe(blocked)
      expect(run.world.behaviorTagWrites(), at).toMatchObject({ Seen: blocked, Clear: !blocked })

      // The 50 ms PLC samples every third parts step. It sees entry at 6 and exit at 207.
      const plc = run.controller!.snapshot()
      expect(plc.scansRun, at).toBe(Math.floor((step - 1) / 3))
      if (step < 4) continue
      const detected = step >= 7 && step <= 207
      expect(plc.inputs, at).toMatchObject({ Seen: detected, Clear: !detected })
      expect(plc.outputs.Detected, at).toBe(detected)
      expect(frame.lamps?.curtain?.muting, at).toBe(detected)
    }
  } finally { run.dispose() }
})

it.each(['guided', 'contact'])('distinguishes two cases passing less than 100 ms apart in %s motion', mode => {
  const scene = line(2, [-1.6, -1.92])
  const physicsPlan = mode === 'guided' ? factoryPlan({ scene }) : undefined
  if (mode === 'guided') expect(physicsPlan).toBeDefined()
  const w = new SimWorld(contacts, scene, { hz: 60, physicsPlan })
  try {
    const edges: number[] = []
    let blocked = false
    for (let i = 0; i < 100; i++) {
      w.step()
      const { Seen, Clear } = w.behaviorTagWrites()
      expect(Clear).toBe(!Seen)
      if (Seen !== blocked) {
        blocked = !blocked
        edges.push(i)
      }
    }
    expect(edges).toHaveLength(4)
    expect((edges[2]! - edges[1]!) / w.hz).toBeLessThan(FLICKER_GAP)
    expect(flickers(w)).toEqual([])
    if (physicsPlan) expect(w.captureLocal()).not.toBeNull()
  } finally { w.dispose() }
})

it('tracks a change of blocker with identical readings on one ray and a curtain', () => {
  const scene = line(0, [0, -1])
  const run = new SimulationEngine(contacts, scene, { hz: 60, recordInputs: true })
  const move = (partId: string, x: number) =>
    run.input({ type: 'moveBody', partId, position: [x, 0.85, 0], rotation: [0, 0, 0, 1] })
  try {
    for (const partId of ['box0', 'box1']) run.input({ type: 'freezeBody', partId, frozen: true })
    run.step()
    const first = run.world.frame().beamHits!
    const secondId = run.world.frame().ids[1]!
    move('box0', 1)
    move('box1', 0)
    run.step()
    const next = run.world.frame().beamHits!
    expect(next.eye).toBe(first.eye)
    expect(next.curtain).toBe(first.curtain)
    move('box1', -1)
    run.step()
    move('box1', 0)
    run.step()
    const hits = flickers(run.world)
    expect(hits.map(f => f.link).sort()).toEqual(['beams', 'beams#5', 'beams#6', 'lens'])
    for (const f of hits) expect(f.cargo).toBe(secondId)
    expect(hits.find(f => f.link === 'beams')!.at).toEqual([0, 0.81, -0.1])
    const replay = new SimulationEngine(contacts, scene, { hz: 60 })
    try {
      expect(replayInto(replay, run.readRun()!).mismatch).toBeNull()
      expect(flickers(replay.world)).toEqual(hits)
    } finally { replay.dispose() }
  } finally { run.dispose() }
})

it('keeps the guided blocker when a branch switches to contact on the clear edge', () => {
  const scene = line(0, [0, -1])
  const original = new SimWorld(contacts, scene, { physicsPlan: factoryPlan({ scene }) })
  try {
    original.step()
    expect(original.behaviorTagWrites().Seen).toBe(true)
    const restore = original.captureLocal()!
    for (const returning of ['box0', 'box1']) {
      const w = restore()
      try {
        w.moveBody('box0', [1, 0.85, 0], null)
        w.step()
        expect(w.behaviorTagWrites().Seen).toBe(false)
        w.moveBody(returning, [0, 0.85, 0], null)
        w.step()
        expect(w.behaviorTagWrites().Seen).toBe(true)
        expect(flickers(w)).toHaveLength(returning === 'box0' ? 4 : 0)
      } finally { w.dispose() }
    }
  } finally { original.dispose() }
})
