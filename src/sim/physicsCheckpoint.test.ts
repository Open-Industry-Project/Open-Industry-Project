/// <reference types="vite/client" />
import { shippedBehavior } from './shippedParts.node'
import initContacts from './contactModule'
import { expect, it } from 'vitest'
import { SCENE_VERSION, type SceneJSON } from '../core/types'
import { buildPackage, type PackageManifest } from './buildPackage'
import { SimulationEngine, contactFactory } from './engine'
import { sceneToProject } from '../core/project/project'
import { projectTrials } from './projectTrials'
import { saveProjectRun } from './projectCheckpoint'
import { ReplayCursor } from './replayCursor'

const Contacts = await initContacts()
const rigs = import.meta.glob('../../examples/parts/{box,belt-conveyor,pallet,unit-load,box-spawner}/rig.json', { eager: true, import: 'default' })

function pkg(dir: string) {
  const path = '../../examples/parts/' + dir + '/'
  return buildPackage(rigs[path + 'rig.json'] as PackageManifest, shippedBehavior(dir))
}

it('seeks and branches from a local copy before an input at the checkpoint', () => {
  const box = pkg('box')
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [box], parts: [
    { type: 'part', packageId: box.id, id: 'box', position: [0, 8, 0], rotationY: 0, params: {} },
  ] }
  const source = 'PROGRAM Main VAR Count : DINT; END_VAR Count := Count + 1; END_PROGRAM'
  const create = contactFactory(Contacts)
  const run = create(scene, { hz: 60, recordInputs: true })
  run.input({ type: 'runProgram', runs: [{ controller: null, source, periodSec: 0.02 }] })
  for (let i = 0; i < 60; i++) run.step()
  const count = run.controller!.snapshot().watch?.Count
  expect(count).toBeGreaterThan(0)
  const height = run.world.frame().positions[1]
  run.input({ type: 'writePlcVars', values: { Count: 1000 } })
  for (let i = 0; i < 90; i++) run.step()
  const log = run.readRun()!
  run.dispose()
  let starts = 0
  const cursor = new ReplayCursor(log, (initial, settings) => {
    starts++
    return create(initial, settings)
  })
  try {
    const future = cursor.seek(1.5, ['Count'])
    expect(future.fallback).toBeUndefined()
    expect(future.states[0]?.plc?.variables?.Count).toBeGreaterThan(1000)
    const past = cursor.seek(1, ['Count'])
    expect(past.frame?.positions[1]).toBe(height)
    expect(past.states[0]?.plc?.variables?.Count).toBe(count)
    const fork = cursor.branch(60)
    try {
      expect(fork.readRun()?.inputs.map(row => row.input.type)).toEqual(['runProgram'])
      expect(fork.world.stateHash()).toBe(past.worldHash)
      expect(fork.controller?.stateHash()).toBe(past.plcHash)
      fork.step()
      expect(fork.controller!.snapshot().watch?.Count).toBeLessThan(1000)
    } finally { fork.dispose() }
    expect(cursor.seek(1.5, ['Count'])).toEqual(future)
    expect(starts).toBe(1)
  } finally { cursor.dispose() }
})

it('replays a changed cargo definition when the live body still has its original size', () => {
  const box = (length: number) => buildPackage({
    id: 'test.cargo-edit', name: 'Box', geometry: { kind: 'cargo', cargoKind: 'box', size: { length, width: 0.4, height: 0.4 } },
  }, 'definePart({ step() {} })')
  const initial = box(0.4)
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [initial], parts: [
    { type: 'part', id: 'box', packageId: initial.id, position: [0, 2, 0], rotationY: 0, params: {} },
  ] }
  const run = new SimulationEngine(Contacts, scene, { recordInputs: true })
  try {
    run.step()
    run.input({ type: 'reloadPackage', pkg: box(1.2) })
    run.step()
    const point = saveProjectRun(run, contactFactory(Contacts))
    expect(point.method).toBe('replay')
    const copy = point.restore()
    try {
      expect(copy.world.frame().halfExtents).toEqual(run.world.frame().halfExtents)
    } finally { copy.dispose() }
  } finally { run.dispose() }
})

it.each([true, false])('restores contacts and velocities directly with flow tracking %s', flowFacts => {
  const box = pkg('box')
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [box], parts: [0.21, 0.63, 4, 5].map((y, i) => ({
    type: 'part', packageId: box.id, id: 'box' + i, position: [i === 3 ? 2 : 0, y, 0], rotationY: 0, params: {},
  })) }
  const original = new SimulationEngine(Contacts, scene, { recordInputs: true, flowFacts, hz: 120 })
  try {
    for (let i = 0; i < 65; i++) original.step()
    original.world.drainFlowFacts()
    const checkpoint = original.nativeCheckpoint()!
    expect(checkpoint).not.toBeNull()
    try {
      const branch = checkpoint.restore()
      try {
        expect(branch.world.stepCount).toBe(65)
        expect(branch.world.phaseMs.solver).toBe(0)
        for (let i = 0; i < 185; i++) {
          original.step()
          branch.step()
          expect(branch.world.stateHash()).toBe(original.world.stateHash())
          expect(branch.world.drainFlowFacts()).toEqual(original.world.drainFlowFacts())
        }
        expect(branch.readRun()).toEqual(original.readRun())
        expect(branch.world.flowFactsOf()).toEqual(original.world.flowFactsOf())
        if (flowFacts) expect(branch.world.flowFactsOf().facts.length).toBeGreaterThan(0)
      } finally { branch.dispose() }
      const again = checkpoint.restore()
      try {
        expect(again.world.stepCount).toBe(65)
        again.input({ type: 'freezeBody', partId: 'box2', frozen: true })
        again.input({ type: 'moveBody', partId: 'box2', position: [2, 4, 0], rotation: null })
        const pinned = again.nativeCheckpoint()!
        try {
          const fork = pinned.restore()
          try {
            for (let i = 0; i < 36; i++) {
              if (i === 12) for (const run of [again, fork]) run.input({ type: 'freezeBody', partId: 'box2', frozen: false })
              again.step()
              fork.step()
              expect(fork.world.stateHash()).toBe(again.world.stateHash())
            }
            expect(fork.world.frame().positions[7]).toBeLessThan(4)
          } finally { fork.dispose() }
        } finally { pinned.dispose() }
      } finally { again.dispose() }
    } finally { checkpoint.dispose() }
    expect(() => checkpoint.restore()).toThrow(/disposed/)
  } finally { original.dispose() }
})

it('restores an interrupted machine with traffic still in transit on another link', () => {
  const station = (name: string) => ({
    controller: '$machine/' + name, machinePlc: name, instances: [name],
    source: `PROGRAM P VAR_INPUT InCount : DINT; END_VAR
      VAR_OUTPUT Count : DINT; END_VAR Count := Count + 1; END_PROGRAM
      CONFIGURATION C RESOURCE R ON PLC TASK T(INTERVAL := T#10ms, PRIORITY := 1);
      PROGRAM ${name} WITH T : P; END_RESOURCE END_CONFIGURATION`,
  })
  const box = pkg('box')
  const run = new SimulationEngine(Contacts, { version: SCENE_VERSION, packages: [box], parts: [
    { type: 'part', packageId: box.id, id: 'cargo', position: [0, 5, 0], rotationY: 0, params: {} },
  ] }, { recordInputs: true, hz: 60 })
  try {
    run.input({ type: 'runProgram', runs: [
      { ...station('A'), network: [{ from: 'A.Count', to: 'B.InCount', delayMs: 50 }] },
      station('B'), station('C1'),
    ] })
    for (let i = 0; i < 4; i++) run.step()
    run.input({ type: 'controlMachinePlc', name: 'C1', action: 'stop' })
    const checkpoint = run.nativeCheckpoint()!
    expect(checkpoint).not.toBeNull()
    try {
      const branch = checkpoint.restore()
      try {
        for (const engine of [run, branch]) {
          engine.input({ type: 'controlMachinePlc', name: 'C1', action: 'restart' })
          for (let i = 0; i < 5; i++) engine.step()
        }
        expect(branch.controller!.snapshot().watch?.['B.InCount']).toBeGreaterThan(0)
        expect(branch.controller!.stateHash()).toBe(run.controller!.stateHash())
        expect(branch.readRun()).toEqual(run.readRun())
      } finally { branch.dispose() }
    } finally { checkpoint.dispose() }
  } finally { run.dispose() }
})

it.each([true, false])('branches after live PLC changes, multiple controllers %s', multiple => {
  const box = pkg('box')
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [box], parts: [
    { type: 'part', packageId: box.id, id: 'cargo', position: [0, 5, 0], rotationY: 0, params: {} },
  ] }
  const source = 'PROGRAM Main VAR_OUTPUT Count : DINT; END_VAR Count := Count + 1; END_PROGRAM'
  const run = new SimulationEngine(Contacts, scene, { recordInputs: true, hz: 60 })
  try {
    for (let i = 0; i < 4; i++) run.step()
    run.input({ type: 'runProgram', runs: [{ controller: null, source, periodSec: 0.01 },
      ...(multiple ? [{ controller: 'Cell', source, periodSec: 0.033 }] : [])] })
    for (let i = 0; i < 13; i++) run.step()
    if (!multiple) expect(run.applyProgram(source.replace('+ 1', '+ 2'))).toBe(true)
    run.input({ type: 'setScanPeriod', periodSec: 0.023 })
    run.input({ type: 'writePlcVars', values: { Count: 200 } })
    run.input({ type: 'setForces', forces: { Count: 42 } })
    const saved = run.nativeCheckpoint()!
    expect(saved).not.toBeNull()
    try {
      const copy = saved.restore()
      try {
        expect(copy.world.phaseMs.solver).toBe(0)
        for (let i = 0; i < 73; i++) {
          if (i === 16) for (const branch of [run, copy]) branch.input({ type: 'setForces', forces: {} })
          run.step()
          copy.step()
          expect(copy.controller!.stateHash()).toBe(run.controller!.stateHash())
          expect(copy.controller!.snapshot({ watch: false }).outputs).toEqual(run.controller!.snapshot({ watch: false }).outputs)
        }
        expect(copy.readRun()).toEqual(run.readRun())
      } finally { copy.dispose() }
    } finally { saved.dispose() }
  } finally { run.dispose() }
})

it.each([false, true])('restores a running conveyor without replay, PLC %s', controlled => {
  const box = pkg('box'), belt = pkg('belt-conveyor')
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [box, belt], parts: [
    { type: 'part', packageId: belt.id, id: 'belt', position: [-2, 1, 0], rotationY: 0,
      params: { segments: [[4, 0]], speed: 1, legs: false, encoderTag: 'Distance', pulseTag: 'Tick',
        velocityTag: 'Speed', runningTag: 'Running', ...(controlled ? { runTag: 'Motor', accelTime: 4 } : {}) } },
    { type: 'part', packageId: box.id, id: 'box', position: [0, 1.25, 0], rotationY: 0, params: {} },
  ] }
  const original = new SimulationEngine(Contacts, scene, { recordInputs: true, hz: 60 })
  try {
    if (controlled) {
      original.input({ type: 'setDrivenTags', tags: ['Motor'] })
      original.input({ type: 'runProgram', runs: [{ controller: null, periodSec: 0.013,
        source: 'PROGRAM Main VAR_OUTPUT Motor : BOOL; END_VAR VAR t : TON; END_VAR t(IN := TRUE, PT := T#1600ms); Motor := NOT t.Q; END_PROGRAM' }] })
    }
    for (let i = 0; i < 65; i++) original.step()
    expect(original.world.frame().positions[0]).toBeGreaterThan(controlled ? 0 : 0.5)
    expect(original.world.behaviorTagWrites().Distance).toBeGreaterThan(0)
    original.world.drainFlowFacts()
    const checkpoint = original.nativeCheckpoint()!
    expect(checkpoint).not.toBeNull()
    try {
      const branch = checkpoint.restore()
      try {
        expect(branch.world.phaseMs.solver).toBe(0)
        if (controlled) {
          expect(branch.controller!.snapshot({ watch: false })).toEqual(original.controller!.snapshot({ watch: false }))
          expect(branch.world.componentState()).toEqual(original.world.componentState())
        }
        for (let i = 0; i < 180; i++) {
          expect(branch.world.behaviorTagWrites()).toEqual(original.world.behaviorTagWrites())
          expect(branch.world.frame().conveyorMotion).toEqual(original.world.frame().conveyorMotion)
          original.step()
          branch.step()
          expect(branch.world.stateHash()).toBe(original.world.stateHash())
          expect(branch.world.drainFlowFacts()).toEqual(original.world.drainFlowFacts())
        }
        expect(branch.readRun()).toEqual(original.readRun())
        if (controlled) {
          expect(branch.controller!.snapshot({ watch: false }).outputs.Motor).toBe(false)
          const second = checkpoint.restore()
          try {
            expect(second.controller!.snapshot({ watch: false }).outputs.Motor).toBe(true)
            second.input({ type: 'setTags', tags: { Motor: false } })
            const paused = second.nativeCheckpoint()!
            try {
              const next = paused.restore()
              try {
                for (let i = 0; i < 35; i++) {
                  if (i === 12) for (const run of [second, next]) run.input({ type: 'setTags', tags: {} })
                  second.step()
                  next.step()
                  expect(next.world.behaviorTagWrites()).toEqual(second.world.behaviorTagWrites())
                  expect(next.world.componentState()).toEqual(second.world.componentState())
                }
              } finally { next.dispose() }
            } finally { paused.dispose() }
          } finally { second.dispose() }
        } else expect(branch.world.flowFactsOf().facts.length).toBeGreaterThan(0)
      } finally { branch.dispose() }
    } finally { checkpoint.dispose() }
  } finally { original.dispose() }
})

it.each([false, true])('copies joined cargo and replaced body keys, finished product %s', finish => {
  const cargo = (id: string, extra: object = {}) => buildPackage({
    id, name: id, geometry: { kind: 'cargo', cargoKind: 'box', size: { length: 0.1, width: 0.1, height: 0.1 } },
    ...extra,
  }, 'definePart({ step() {} })')
  const base = cargo('test.base', { assembly: {
    product: 'kit', slots: [{ name: 'lid', part: 'test.lid', at: [0, 0.1, 0] }],
    ...(finish && { becomes: { part: 'test.kit', at: [0, 0.05, 0] } }),
  } })
  const scene: SceneJSON = {
    version: SCENE_VERSION, packages: [base, cargo('test.lid'), cargo('test.kit')],
    parts: [
      { type: 'part', packageId: base.id, id: 'base', position: [0, 1, 0], rotationY: 0, params: {} },
      { type: 'part', packageId: 'test.lid', id: 'lid', position: [0, 1.1, 0], rotationY: 0, params: {} },
    ],
  }
  const run = new SimulationEngine(Contacts, scene, { recordInputs: true, hz: 60 })
  try {
    for (let i = 0; i < 5; i++) run.step()
    const frame = run.world.frame()
    expect(frame.count).toBe(finish ? 1 : 2)
    expect(run.world.cargoMarks()[0]).toMatchObject({ assembled: true, lid: true })
    const point = saveProjectRun(run, () => { throw Error('Unexpected replay') })
    try {
      expect(point.method).toBe('copy')
      const branch = point.restore()
      try {
        expect(branch.world.frame().ids).toEqual(frame.ids)
        expect(branch.world.cargoMarks()).toEqual(run.world.cargoMarks())
        const bodyId = frame.ids[frame.count - 1]!
        for (const current of [run, branch]) {
          current.input({ type: 'grabBody', bodyId })
          current.input({ type: 'setGrabbedPose', bodyId, position: [1, 3, 0], quat: [0, 0, 0, 1] })
          current.step()
        }
        const held = saveProjectRun(branch, () => { throw Error('Unexpected replay') })
        try {
          expect(held.method).toBe('copy')
          const other = held.restore()
          try {
            for (const current of [run, branch, other]) {
              current.input({ type: 'releaseBody', bodyId })
              for (let i = 0; i < 100; i++) current.step()
            }
            expect(other.readRun()).toEqual(run.readRun())
            expect(branch.readRun()).toEqual(run.readRun())
            expect(other.world.cargoMarks()).toEqual(run.world.cargoMarks())
          } finally { other.dispose() }
        } finally { held.dispose?.() }
      } finally { branch.dispose() }
      const again = point.restore()
      try {
        expect(again.world.frame().positions).toEqual(frame.positions)
        expect(again.world.cargoMarks()[0]).toMatchObject({ assembled: true, lid: true })
      } finally { again.dispose() }
    } finally { point.dispose?.() }
    expect(() => point.restore()).toThrow(/disposed/)
  } finally { run.dispose() }
})

it('restores the feed interval with spawned cargo without repeating a release', () => {
  const feed = pkg('box-spawner')
  const run = new SimulationEngine(Contacts, { version: SCENE_VERSION, packages: [feed, pkg('box')], parts: [
    { type: 'part', packageId: feed.id, id: 'feed', position: [0, 5, 0], rotationY: 0,
      params: { fixedRate: true, boxesPerMinute: 120, countTag: 'Produced' } },
  ] }, { hz: 60, recordInputs: true })
  try {
    for (let i = 0; i < 55; i++) run.step()
    expect(run.world.measurements().spawnedTotal).toBeGreaterThan(1)
    const point = saveProjectRun(run, () => { throw Error('Unexpected replay') })
    try {
      expect(point.method).toBe('copy')
      const other = point.restore()
      try {
        for (let i = 0; i < 120; i++) {
          expect(other.world.behaviorTagWrites()).toEqual(run.world.behaviorTagWrites())
          expect(other.world.stateHash()).toBe(run.world.stateHash())
          expect(other.world.measurements()).toEqual(run.world.measurements())
          other.step()
          run.step()
        }
        expect(other.readRun()).toEqual(run.readRun())
      } finally { other.dispose() }
    } finally { point.dispose?.() }
  } finally { run.dispose() }
})

it('keeps undrained tag changes and consumes a pending feed press exactly once', () => {
  const feed = pkg('box-spawner')
  const run = new SimulationEngine(Contacts, { version: SCENE_VERSION, packages: [feed, pkg('box')], parts: [
    { type: 'part', packageId: feed.id, id: 'feed', position: [0, 5, 0], rotationY: 0,
      params: { fixedRate: true, boxesPerMinute: 120, countTag: 'Produced' } },
  ] }, { hz: 60, recordInputs: true, recordTags: true })
  try {
    for (let i = 0; i < 12; i++) run.step()
    const produced = run.world.measurements().spawnedTotal
    expect(produced).toBeGreaterThan(0)
    run.input({ type: 'usePart', partId: 'feed' })
    const point = run.nativeCheckpoint()!
    expect(point).not.toBeNull()
    try {
      const copy = point.restore()
      try {
        const changes = run.world.drainTagChanges()
        expect(changes.length).toBeGreaterThan(0)
        expect(copy.world.drainTagChanges()).toEqual(changes)
        for (const branch of [run, copy]) {
          for (let i = 0; i < 60; i++) branch.step()
          expect(branch.world.measurements().spawnedTotal).toBe(produced)
          branch.input({ type: 'usePart', partId: 'feed' })
          for (let i = 0; i < 40; i++) branch.step()
          expect(branch.world.measurements().spawnedTotal).toBeGreaterThan(produced)
        }
        expect(copy.world.drainTagChanges()).toEqual(run.world.drainTagChanges())
        expect(copy.readRun()).toEqual(run.readRun())
      } finally { copy.dispose() }
    } finally { point.dispose() }
  } finally { run.dispose() }
})

it('keeps authored pallet membership, attributes and film after disposing the source', () => {
  const load = pkg('unit-load')
  const run = new SimulationEngine(Contacts, { version: SCENE_VERSION, packages: [load, pkg('pallet'), pkg('box')], parts: [
    { type: 'part', packageId: load.id, id: 'load', position: [0, 1, 0], rotationY: 0,
      params: { courses: 1, wrapped: true, loadId: 'L-23' } },
  ] }, { hz: 60, recordInputs: true })
  try {
    for (let i = 0; i < 10; i++) run.step()
    const frame = run.world.frame()
    expect(frame.dressings?.length).toBeGreaterThan(0)
    const point = saveProjectRun(run, () => { throw Error('Unexpected replay') })
    try {
      expect(point.method).toBe('copy')
      for (let i = 0; i < 90; i++) run.step()
      const log = run.readRun()
      run.dispose()
      const other = point.restore()
      try {
        expect(other.world.frame().marks).toEqual(frame.marks)
        expect(other.world.frame().dressings).toEqual(frame.dressings)
        for (let i = 0; i < 90; i++) other.step()
        expect(other.readRun()).toEqual(log)
      } finally { other.dispose() }
    } finally { point.dispose?.() }
  } finally { run.dispose() }
})

it('shares a contact prefix across project tests and releases it with the series', () => {
  const box = pkg('box')
  const project = sceneToProject({ version: SCENE_VERSION, packages: [box], parts: [
    { type: 'part', packageId: box.id, id: 'box', position: [0, 4, 0], rotationY: 0, params: {} },
  ] }, '', 'Drop', 10, undefined, undefined, 60)
  const base = { duration: 1, checks: [] }
  const create = contactFactory(Contacts)
  let starts = 0
  const series = projectTrials((scene, settings) => {
    starts++
    return create(scene, settings)
  }, project, base, { step: 30, cargo: [0.2, 0.5, 0.8], kept: new Map() })
  try {
    const first = series(base)
    expect(first.cargo?.length).toBe(3)
    expect(series(base)).toEqual(first)
    expect(starts).toBe(1)
    series.dispose()
    expect(series(base)).toEqual(first)
    expect(starts).toBe(2)
  } finally { series.dispose() }
})
