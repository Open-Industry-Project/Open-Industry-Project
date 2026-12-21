/// <reference types="node" />
import { shippedBehavior } from './shippedParts.node'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import initContacts from './contactModule'
import { describe, expect, it } from 'vitest'
import { validateScene } from '../core/scene/scene'
import { SCENE_VERSION, type SceneJSON } from '../core/types'
import { buildPackage } from './buildPackage'
import type { PackageManifest } from './buildPackage'
import { SimulationEngine } from './engine'
import { compileDevice } from './deviceCompiler'
import { create, destroy, error, stepDirect, type BehaviorInput } from './embeddedBehavior'
import { resumeCheckpoint } from './reproduce'
import { SimWorld } from './world'

// A mixed product stream read by code: the Spawner hands each item a value of one attribute from a cycle list (ctx.spawn
// `marks`), and the Barcode Scanner reads it off each case crossing its scan line onto its code tag, marking the one
// case it read (ctx.markHit). What has to hold: the codes come out in the order the spawner gave them, each case is
// read once, and a case carries both the code and the scanned mark downstream.

const Contacts = await initContacts()
const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

function loadExample(dir: string): { manifest: PackageManifest; behavior: string } {
  const rig = JSON.parse(readFileSync(join(repo, 'examples', 'parts', dir, 'rig.json'), 'utf8')) as PackageManifest
  const behavior = shippedBehavior(dir)
  return { manifest: rig, behavior }
}
const pkg = (dir: string) => {
  const e = loadExample(dir)
  return buildPackage(e.manifest, e.behavior)
}

const DECK_Y = 1
/** a long deck along x at DECK_Y, running at 0.6 m/s */
const deck = buildPackage(
  { id: 'acme.deck', name: 'Deck', geometry: { kind: 'rig', links: [{ name: 'deck', shape: { kind: 'box', size: [12, 0.1, 1.4] }, offset: [0, -0.05, 0], conveys: true }], joints: [], bounds: { length: 12, width: 1.4, top: 0.1 } } },
  'definePart({ step(ctx) { ctx.setSurfaceVelocity({ x: 0.6, y: 0, z: 0 }) } })',
)

function line(mix: Record<string, string | boolean>) {
  const res = validateScene({
    version: SCENE_VERSION,
    packages: [deck, pkg('box'), pkg('box-spawner'), pkg('barcode-scanner')],
    parts: [
      { id: 'deck', type: 'part', packageId: 'acme.deck', position: [0, DECK_Y, 0], rotationY: 0, params: {} },
      { id: 'feed', type: 'part', packageId: 'oip.box-spawner', position: [-5, DECK_Y + 0.7, 0], rotationY: 0, params: { boxesPerMinute: 20, ...mix } },
      // its local Z (travel) turned onto the deck's +x
      { id: 'scan', type: 'part', packageId: 'oip.barcode-scanner', position: [1, 0, 0], rotationY: Math.PI / 2, params: { width: 1.6, surfaceHeight: DECK_Y, readTag: 'Read', countTag: 'Count', codeTag: 'Code', labelTag: 'Label' } },
    ],
  })
  if (!res.ok) throw new Error(`scene invalid: ${res.errors.join('; ')}`)
  return res.scene
}

function world(mix: Record<string, string | boolean>): SimWorld {
  return new SimWorld(Contacts, line(mix))
}

const tag = (w: SimWorld, name: string): unknown => w.frame().tags?.scan?.[name]

it.each(['indexed', 'reference', 'direct'] as const)('runs a standalone %s scanner with isolated labels, pulses and counts', mode => {
  const scanner = shippedBehavior('barcode-scanner')
  const params = JSON.stringify({ readTag: 'Good', countTag: 'Count', codeTag: 'Code', labelTag: 'Label', codeMark: 'barcode' })
  const open = () => create(scanner, params, undefined, undefined, undefined,
    mode === 'reference' ? 'reference' : 'indexed', mode === 'indexed' ? compileDevice : undefined)
  const handle = open()
  const other = open()
  try {
    expect(handle, error()).toBeGreaterThan(0)
    const cases: [string | number | boolean, number, string][] = [
      ['00145', 145, '00145'],
      ['A-12', 0, 'A-12'],
      [38.75, 38, '38.75'],
      [false, 0, ''],
      [true, 1, ''],
      ['x'.repeat(1100), 0, 'x'.repeat(1024)],
    ]
    for (const [index, [barcode, Code, Label]] of cases.entries()) {
      const Count = index + 1
      let last = null
      for (let tick = 0; tick < 20; tick++) {
        const input: BehaviorInput = {
          beams: { scanLine: { hit: true, distance: 0.1, color: [1, 1, 1], marks: { barcode, scanned: tick > 0 } } },
          zones: { read: 1 }, zoneMarks: { read: { scanned: Number(tick > 0) } },
        }
        const out = stepDirect(handle, input, 1 / 60)
        expect(out, error()).not.toBeNull()
        if (tick === 0) {
          expect(out!.tags).toEqual({ Good: true, Count, Code, Label })
          expect(out!.lamps).toEqual({ scan: true, read: true })
          expect(out!.cargoOps).toEqual([{ op: 'markHit', beam: 'scanLine', key: 'scanned', value: true }])
        } else {
          // The 0.25 s pulse starts on tick 0 and decays by dt each following tick, clearing on tick 16 at 60 Hz.
          const good = tick <= 15
          expect(out!.cargoOps).toBeUndefined()
          expect(out!.tags).toEqual({ Good: good, Count, Code, Label })
          expect(out!.lamps).toEqual({ scan: true, read: good })
        }
        last = out
      }
      expect(last!.tags).toEqual({ Good: false, Count, Code, Label })
      expect(stepDirect(other, {}, 1 / 60)!.tags).toEqual({ Good: false, Count: 0, Code: 0, Label: '' })
    }
  } finally {
    destroy(handle)
    destroy(other)
  }
  const fresh = open()
  try {
    expect(stepDirect(fresh, {}, 1 / 60)!.tags).toEqual({ Good: false, Count: 0, Code: 0, Label: '' })
  } finally { destroy(fresh) }
})

/** run `seconds`, returning the code on the tag at each rising edge of the good-read pulse */
function codesRead(w: SimWorld, seconds: number): number[] {
  const out: number[] = []
  let was = false
  for (let i = 0; i < seconds * 60; i++) {
    w.step()
    const read = tag(w, 'Read') === true
    if (read && !was) out.push(tag(w, 'Code') as number)
    was = read
  }
  return out
}

describe('a mixed stream read by code (spawner marks, scanner code tag)', () => {
  it('reads a label as it is printed onto the label tag: letters, and digits with their leading zeros', () => {
    const w = world({ mixAttribute: 'code', mixValues: 'A-100, 0012345, 7' })
    const seen: [unknown, unknown][] = []
    let was = false
    for (let i = 0; i < 20 * 60 && seen.length < 3; i++) {
      w.step()
      const read = tag(w, 'Read') === true
      if (read && !was) seen.push([tag(w, 'Label'), tag(w, 'Code')])
      was = read
    }
    // (text that is not digits has no code; digits in text are the number they spell)
    expect(w.componentState()).toContain('scanner')
    expect(seen).toEqual([['A-100', 0], ['0012345', 12345], ['7', 7]])
    w.dispose()
  })

  it('reads each case once, in the order the spawner coded them', () => {
    const w = world({ mixAttribute: 'code', mixValues: '7, 9, 9' })
    const codes = codesRead(w, 20)
    expect(codes.length).toBeGreaterThanOrEqual(4)
    expect(codes).toEqual([7, 9, 9, 7, 9, 9, 7].slice(0, codes.length))
    expect(tag(w, 'Count')).toBe(codes.length)
    // every case read carries its code and the scanned mark, and no case was read twice
    const marks = w.cargoMarks().filter((m) => m?.scanned === true)
    expect(marks.length).toBe(codes.length)
    expect(marks.map((m) => m!.code)).toEqual(codes)
    w.dispose()
  })

  it('starts each case with several attributes when the spawner names several', () => {
    const w = world({ mixAttribute: 'code, metal', mixValues: '7|false, 9|true, 11|' })
    const codes = codesRead(w, 20)
    expect(codes.slice(0, 3)).toEqual([7, 9, 11])
    const marks = w.cargoMarks().filter((m) => m?.scanned === true)
    expect(marks.slice(0, 3).map((m) => [m!.code, m!.metal])).toEqual([[7, false], [9, true], [11, undefined]])
    w.dispose()
  })

  it('reads 0 for a case with no code, and counts it all the same', () => {
    const w = world({})
    const codes = codesRead(w, 16)
    expect(codes.length).toBeGreaterThanOrEqual(2)
    expect(codes.every((c) => c === 0)).toBe(true)
    w.dispose()
  })
})

it('copies a scanner label and a manual lamp test while their pulses are high', () => {
  const { manifest, behavior } = loadExample('box')
  const box = buildPackage({ ...manifest, id: 'test.labelled' }, behavior.replace('passive;',
    'param code: string = "00145" { attribute: true };\n  passive;'))
  const scanner = pkg('barcode-scanner'), tower = pkg('stack-light')
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [box, scanner, tower], parts: [
    { id: 'box', type: 'part', packageId: box.id, position: [0, 1.1, 0], rotationY: 0, params: { height: 0.2 } },
    { id: 'scan', type: 'part', packageId: scanner.id, position: [0, 0, 0], rotationY: 0,
      params: { surfaceHeight: 1, readTag: 'Read', countTag: 'Count', codeTag: 'Code', labelTag: 'Label' } },
    { id: 'lamp', type: 'part', packageId: tower.id, position: [3, 0, 0], rotationY: 0, params: {} },
  ] }
  const world = new SimWorld(Contacts, scene, { hz: 60 })
  try {
    world.usePart('lamp')
    world.step()
    expect(world.behaviorTagWrites()).toMatchObject({ Read: true, Code: 145, Label: '00145', Count: 1 })
    const point = world.captureContactTrial()!
    expect(point).not.toBeNull()
    try {
      const copy = point.restore()
      try {
        for (let i = 0; i < 30; i++) {
          expect(copy.componentState()).toBe(world.componentState())
          expect(copy.stateHash()).toBe(world.stateHash())
          expect(copy.behaviorTagWrites()).toEqual(world.behaviorTagWrites())
          expect(copy.cargoMarks()).toEqual(world.cargoMarks())
          copy.step()
          world.step()
        }
        expect(copy.behaviorTagWrites()).toMatchObject({ Read: false, Code: 145, Label: '00145', Count: 1 })
      } finally { copy.dispose() }
    } finally { point.dispose() }
  } finally { world.dispose() }
})

it('continues a scanner pulse and moving cargo from a checkpoint without reissuing earlier events', () => {
  const source = new SimulationEngine(Contacts, line({ mixAttribute: 'code', mixValues: '3, 5' }), { recordInputs: true, hz: 60 })
  try {
    for (let i = 0; i < 1200 && !tag(source.world, 'Read'); i++) source.step()
    expect(tag(source.world, 'Read')).toBe(true)
    expect(source.world.frame().count).toBeGreaterThan(0)
    source.world.drainFlowFacts()
    const branch = resumeCheckpoint(Contacts, source.checkpoint())
    try {
      expect(branch.world.drainFlowFacts()).toEqual([])
      for (let i = 0; i < 215; i++) {
        source.step()
        branch.step()
        expect(branch.world.stateHash()).toBe(source.world.stateHash())
        expect(branch.world.drainFlowFacts()).toEqual(source.world.drainFlowFacts())
        expect(tag(branch.world, 'Read')).toBe(tag(source.world, 'Read'))
      }
      expect(tag(branch.world, 'Code')).toBe(5)
    } finally { branch.dispose() }
  } finally { source.dispose() }
})
