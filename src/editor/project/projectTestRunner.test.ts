import { shippedBehavior } from '../../sim/shippedParts.node'
import initContacts from '../../sim/contactModule'
import { readFileSync } from 'node:fs'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { registerPackage, unregisterPackage } from '../../core/parts/partRegistry'
import type { Controller } from '../../core/controller'
import { PACKAGE_FORMAT, type PartPackage } from '../../core/parts/partPackage'
import { PROJECT_VERSION, sceneToProject } from '../../core/project/project'
import type { ProjectJSON } from '../../core/project/project'
import type { ScenePlc } from '../../core/scene/scenePlcs'
import { SCENE_VERSION } from '../../core/types'
import type { PartInstance, SceneJSON, SdkPart } from '../../core/types'
import { TraceRecorder } from '../../core/project/projectTest'
import type { TestSpec } from '../../core/project/projectTest'
import type { BoxFrame } from '../../core/frame'
import { cargoRows, CargoSnapshots } from '../../core/project/projectProbe'
import { buildPackage } from '../../sim/buildPackage'
import { SimulationEngine } from '../../sim/engine'
import { resolveFaults, runProjectTest, runProjectTestWithEngine } from './projectTestRunner'
import { waitCheck } from '../../sim/partSleep'

// every part left out of a step unasked is asked the long way too, and the two must agree (partSleep.ts)
beforeAll(() => void (waitCheck.on = true))
afterAll(() => void (waitCheck.on = false))

// End-to-end proof of the runner: a real SimWorld + a real ST program wired through the tag bus.
// The program echoes a test-input button (Start) to an actuator tag (Cmd); an "echo" part reflects
// Cmd back out as the observable tag (Echoed). So a passing run exercises every seam the harness
// depends on: scheduled input → PLC scan → setBehaviorInputTags → part behavior → frame().tags →
// the evaluator. Deterministic, no cargo/physics timing - pure comms.

const Contacts = await initContacts()

// reads one tag, writes it straight back out (names come from params) + a joint so it's a valid rig
const ECHO = `
definePart({
  joints: ['j1'],
  params: { inTag: { type: 'string', default: 'Cmd' }, outTag: { type: 'string', default: 'Echoed' } },
  step(ctx) { ctx.writeTag(ctx.params.outTag, ctx.readTag(ctx.params.inTag)) },
})
`

// Start (test input, BOOL) → Cmd (actuator output). Cmd is written every scan, so it reads false
// from t=0 (before Start), keeping Echoed present-and-false until the button is pressed.
const PROGRAM = 'VAR_INPUT Start : BOOL; END_VAR\nVAR_OUTPUT Cmd : BOOL; END_VAR\nCmd := Start;'

function echoPart(): SdkPart {
  return { id: 'e', type: 'part', packageId: 'test.echo', position: [0, 0, 0], rotationY: 0, params: { inTag: 'Cmd', outTag: 'Echoed' } } as SdkPart
}

function project(): ProjectJSON {
  const pkg = buildPackage(
    {
      id: 'test.echo',
      name: 'Echo',
      geometry: {
        kind: 'rig',
        links: [
          { name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] },
          { name: 'arm', parent: 'base', shape: { kind: 'box', size: [0.1, 0.1, 0.1] }, offset: [0, 0.2, 0] },
        ],
        joints: [{ name: 'j1', link: 'arm', type: 'revolute', axis: [0, 1, 0], min: -1, max: 1 }],
      },
    },
    ECHO,
  )
  return {
    version: PROJECT_VERSION,
    name: 'Runner Test',
    packages: [pkg],
    scene: { version: SCENE_VERSION, parts: [echoPart()] },
    stProgram: PROGRAM,
  }
}

describe('runProjectTest', () => {
  afterEach(() => unregisterPackage('test.echo'))

  it('releases the selected engine when a frame reader interrupts a run', () => {
    let disposed = 0
    expect(() => runProjectTestWithEngine((scene, settings) => {
      const engine = new SimulationEngine(Contacts, scene, settings)
      return {
        world: engine.world,
        get controller() { return engine.controller },
        attach: (message, next) => engine.attach(message, next),
        scan: port => engine.scan(port),
        input: action => engine.input(action),
        step: () => engine.step(),
        dispose() { engine.dispose(); disposed++ },
      }
    }, project(), { duration: 1, checks: [{ at: 1, tag: 'Cmd', equals: false }] }, {
      onFrame() { throw Error('reader stopped') },
    })).toThrow('reader stopped')
    expect(disposed).toBe(1)
  })

  it('keeps untraced controller inputs when selecting a few tags on a wide line', () => {
    const p = project()
    p.stProgram = 'VAR_INPUT Echoed : BOOL; END_VAR\nVAR_OUTPUT Cmd : BOOL; END_VAR\nCmd := Echoed;'
    p.scene.parts = Array.from({ length: 40 }, (_, i) => ({
      ...echoPart(), id: 'sensor' + i, position: [0, 0, 2 * i],
      params: { inTag: 'Start', outTag: i ? 'Extra' + i : 'Echoed' },
    }))
    const spec: TestSpec = {
      duration: 1,
      inputs: [{ at: 0.2, tag: 'Start', value: true }, { at: 0.7, tag: 'Start', value: false }],
      checks: [{ at: 0.5, tag: 'Cmd', equals: true }, { at: 0.9, tag: 'Cmd', equals: false }],
    }
    const all = new TraceRecorder('all'), some = new TraceRecorder(['Cmd', 'Extra39'])
    const full = runProjectTest(Contacts, p, spec, { trace: all })
    const narrow = runProjectTest(Contacts, p, spec, { trace: some })
    expect(narrow.ok).toBe(true)
    expect(narrow).toEqual(full)
    expect(some.result()).toEqual(all.result().filter(row => row.tag === 'Cmd' || row.tag === 'Extra39'))
  })

  it('drives an ST program through the tag bus and passes when the checks hold', () => {
    const spec: TestSpec = {
      duration: 1,
      inputs: [{ at: 0.5, tag: 'Start', value: true }],
      checks: [
        { at: 0.2, tag: 'Echoed', equals: false }, // before the button, the belt command is off
        { eventually: true, within: 1, tag: 'Echoed', equals: true }, // the press propagates through
      ],
    }
    const result = runProjectTest(Contacts, project(), spec)
    expect(result.ok).toBe(true)
    expect(result.checks.map((c) => c.ok)).toEqual([true, true])
  })

  it('reports a failing check with the observed value, not a silent pass', () => {
    const spec: TestSpec = { duration: 1, inputs: [{ at: 0.5, tag: 'Start', value: true }], checks: [{ at: 0.2, tag: 'Echoed', equals: true }] }
    const result = runProjectTest(Contacts, project(), spec)
    expect(result.ok).toBe(false)
    expect(result.checks[0]!.detail).toContain('was false at t=0.2s')
  })

  it('flags a typo\'d tag instead of passing vacuously', () => {
    const spec: TestSpec = { duration: 0.3, checks: [{ always: true, tag: 'Ehcoed', equals: false }] }
    const result = runProjectTest(Contacts, project(), spec)
    expect(result.ok).toBe(false)
    expect(result.checks[0]!.detail).toContain('never appeared')
  })

  it('is deterministic: the same project + spec yields identical results', () => {
    const spec: TestSpec = { duration: 0.8, inputs: [{ at: 0.3, tag: 'Start', value: true }], checks: [{ eventually: true, tag: 'Echoed', equals: true }] }
    const a = runProjectTest(Contacts, project(), spec)
    unregisterPackage('test.echo')
    const b = runProjectTest(Contacts, project(), spec)
    expect(a).toEqual(b)
  })

  it("runs a program from its scene's controller table, where parts and tests address its tags as Instance.Name", () => {
    const p = project()
    const entry = p
    entry.stProgram = 'PROGRAM Echo\nVAR_INPUT Start : BOOL; END_VAR\nVAR_OUTPUT Cmd : BOOL; END_VAR\nCmd := Start;\nEND_PROGRAM\n'
    entry.controller = { tasks: [{ name: 'Fast', intervalMs: 10, priority: 0 }], programs: [{ name: 'Line', type: 'Echo', task: 'Fast' }] }
    ;(entry.scene.parts[0] as SdkPart).params = { inTag: 'Line.Cmd', outTag: 'Echoed' }
    const spec: TestSpec = {
      duration: 1,
      inputs: [{ at: 0.5, tag: 'Line.Start', value: true }],
      checks: [
        { at: 0.2, tag: 'Echoed', equals: false },
        { eventually: true, within: 1, tag: 'Echoed', equals: true },
      ],
    }
    const result = runProjectTest(Contacts, p, spec)
    expect(result.checks.map((c) => (c.ok ? 'ok' : c.detail))).toEqual(['ok', 'ok'])
  })
})

// --- output ownership ----------------------------------------------------------------------------
// Attaching a program is two things, and this pins the second. Shipping tag values is only the app's
// `setTags`. A controller also declares which tags it drives (controller.ts
// setDrivenTags → world.setBehaviorDrivenTags), and that is what ctx.tagDriven reads.
//
// Every `autoWhenDriven` tag param is gated on it (12 of the bundled parts read tagDriven, including
// every conveyor), so without it they all sit in hand mode here while behaving correctly in the app.
// The failure is silent: the tags are all present and correct, so nothing a spec asserts about values
// can see it. Without it, the demo cell's chain transfer is commanded through its whole 2 s push with
// `raised` stuck false, its deck spinning below the roller line, moving nothing.
const OWNED = `
definePart({
  joints: ['j1'],
  params: { inTag: { type: 'string', default: 'Cmd' }, outTag: { type: 'string', default: 'Owned' } },
  step(ctx) { ctx.writeTag(ctx.params.outTag, ctx.tagDriven(ctx.params.inTag)) },
})
`

function ownedProject(): ProjectJSON {
  const pkg = buildPackage(
    {
      id: 'test.owned',
      name: 'Owned',
      geometry: {
        kind: 'rig',
        links: [
          { name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] },
          { name: 'arm', parent: 'base', shape: { kind: 'box', size: [0.1, 0.1, 0.1] }, offset: [0, 0.2, 0] },
        ],
        joints: [{ name: 'j1', link: 'arm', type: 'revolute', axis: [0, 1, 0], min: -1, max: 1 }],
      },
    },
    OWNED,
  )
  const part = { id: 'o', type: 'part', packageId: 'test.owned', position: [0, 0, 0], rotationY: 0, params: { inTag: 'Cmd', outTag: 'Owned' } } as SdkPart
  return {
    version: PROJECT_VERSION,
    name: 'Ownership',
    packages: [pkg],
    scene: { version: SCENE_VERSION, parts: [part] },
    stProgram: PROGRAM,
  }
}

// A normally closed input: the part publishes TRUE from its first step, and the program's copy of it starts FALSE
// until the first scan, which follows that step. A check reads the part's tag until then, so "always TRUE" holds.
describe('runProjectTest - before the first scan', () => {
  afterEach(() => unregisterPackage('test.nc'))
  const ncProject = (): ProjectJSON => {
    const pkg = buildPackage(
      {
        id: 'test.nc',
        name: 'Chain',
        geometry: {
          kind: 'rig',
          links: [
            { name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] },
            { name: 'arm', parent: 'base', shape: { kind: 'box', size: [0.1, 0.1, 0.1] }, offset: [0, 0.2, 0] },
          ],
          joints: [{ name: 'j1', link: 'arm', type: 'revolute', axis: [0, 1, 0], min: -1, max: 1 }],
        },
      },
      `definePart({ joints: ['j1'], step(ctx) { ctx.writeTag('Chain', true) } })`,
    )
    return {
      version: PROJECT_VERSION,
      name: 'Normally closed',
      packages: [pkg],
      scene: { version: SCENE_VERSION, parts: [{ id: 'c', type: 'part', packageId: 'test.nc', position: [0, 0, 0], rotationY: 0, params: {} } as SdkPart] },
      stProgram: 'VAR_INPUT Chain : BOOL; END_VAR\nVAR_OUTPUT Ok : BOOL; Seen : BOOL; END_VAR\nOk := Chain;\nIF NOT Chain THEN Seen := TRUE; END_IF;',
    }
  }

  it('a normally closed tag reads TRUE from the first sample, and the program never sees it FALSE', () => {
    const result = runProjectTest(Contacts, ncProject(), {
      duration: 0.5,
      checks: [
        { always: true, tag: 'Chain', equals: true },
        { always: true, tag: 'Seen', equals: false },
        { eventually: true, tag: 'Ok', equals: true },
      ],
    })
    expect(result.checks.map((c) => c.detail)).toEqual([expect.stringContaining('stayed'), expect.stringContaining('stayed'), expect.stringContaining('reached')])
    expect(result.ok).toBe(true)
  })
})

describe('runProjectTest - output ownership', () => {
  afterEach(() => unregisterPackage('test.owned'))

  it('hands the program its driven tags, so a part gated on ctx.tagDriven runs in AUTO', () => {
    const result = runProjectTest(Contacts, ownedProject(), {
      duration: 0.5,
      checks: [{ eventually: true, within: 0.5, tag: 'Owned', equals: true }],
    })
    expect(result.checks[0]!.ok).toBe(true)
    expect(result.ok).toBe(true)
  })

  it('claims ownership of the program outputs only - an input it merely reads is not driven', () => {
    // Start is a VAR_INPUT the test stimulates; the controller does not drive it, so a part asking
    // about it must read false. Without this the fix could be "call everything driven" and still pass.
    const proj = ownedProject()
    ;(proj.scene.parts[0]! as SdkPart).params.inTag = 'Start'
    const result = runProjectTest(Contacts, proj, {
      duration: 0.5,
      inputs: [{ at: 0.1, tag: 'Start', value: true }],
      checks: [{ always: true, tag: 'Owned', equals: false }],
    })
    expect(result.ok).toBe(true)
  })
})

// --- world probes, against real physics ----------------------------------------------------------
// The tag half above proves the comms seam; this proves the other source: a check reading where a
// body actually is. One cargo box, dropped - nothing in this scene writes a tag at all, so a probe
// is the only thing that could possibly observe it.

const CARGO_BEHAVIOR = 'definePart({ step() {} })'

function cargoProject(): ProjectJSON {
  const pkg = buildPackage(
    { id: 'test.crate', name: 'Crate', geometry: { kind: 'cargo', cargoKind: 'box', size: { length: 0.4, width: 0.4, height: 0.4 } } },
    CARGO_BEHAVIOR,
  )
  const crate: SdkPart = { id: 'c1', type: 'part', packageId: 'test.crate', position: [0, 3, 0], rotationY: 0, params: {} } as SdkPart
  return {
    version: PROJECT_VERSION,
    name: 'Probe Test',
    packages: [pkg],
    scene: { version: SCENE_VERSION, parts: [crate] },
    stProgram: '',
  }
}

describe('runProjectTest - world probes', () => {
  afterEach(() => unregisterPackage('test.crate'))

  it('reads a body position out of the running sim: the crate falls', () => {
    const spec: TestSpec = {
      duration: 1,
      checks: [
        { probe: { pose: { part: 'c1', axis: 'y' } }, at: 0.05, min: 2.9 }, // still up top
        { probe: { pose: { part: 'c1', axis: 'y' } }, eventually: true, max: 2.5 }, // gravity happened
        { probe: { count: { part: 'c1' } }, always: true, equals: 1 }, // never vanished
      ],
    }
    const result = runProjectTest(Contacts, cargoProject(), spec)
    expect(result.checks.map((c) => c.detail)).toBeDefined()
    expect(result.ok).toBe(true)
  })

  it('counts cargo entering and leaving a zone', () => {
    const spec: TestSpec = {
      duration: 1,
      checks: [
        // a zone around the drop point: occupied at the start, empty once the crate falls out
        { probe: { count: { zone: { min: [-1, 2.5, -1], max: [1, 3.5, 1] } } }, at: 0.02, equals: 1 },
        { probe: { count: { zone: { min: [-1, 2.5, -1], max: [1, 3.5, 1] } } }, eventually: true, equals: 0 },
      ],
    }
    expect(runProjectTest(Contacts, cargoProject(), spec).ok).toBe(true)
  })

  it('flags a probe naming a part that is not in the scene, instead of reading 0', () => {
    const spec: TestSpec = { duration: 0.3, checks: [{ probe: { pose: { part: 'c9', axis: 'y' } }, at: 0.1, min: 0 }] }
    const result = runProjectTest(Contacts, cargoProject(), spec)
    expect(result.ok).toBe(false)
    expect(result.checks[0]!.detail).toContain('never appeared')
  })

  it('a failing probe reports the observed number, not a bare false', () => {
    const spec: TestSpec = { duration: 0.3, checks: [{ probe: { pose: { part: 'c1', axis: 'y' } }, at: 0.1, min: 99 }] }
    const result = runProjectTest(Contacts, cargoProject(), spec)
    expect(result.ok).toBe(false)
    expect(result.checks[0]!.detail).toMatch(/pose\(c1\.y\) was [\d.]+ at t=0\.1s, expected ≥ 99/)
  })

  it('is deterministic across runs, like the tag path', () => {
    const spec: TestSpec = { duration: 0.5, checks: [{ probe: { pose: { part: 'c1', axis: 'y' } }, at: 0.4, min: 0 }] }
    const a = runProjectTest(Contacts, cargoProject(), spec)
    unregisterPackage('test.crate')
    const b = runProjectTest(Contacts, cargoProject(), spec)
    expect(a).toEqual(b)
  })
})

describe('runProjectTest - jam', () => {
  afterEach(() => unregisterPackage('test.crate'))

  // the crate falls from y=3; the jam's zone sits across its path, so it is caught on the way down, held, and let go
  const zone = { min: [-1, 1.5, -1] as [number, number, number], max: [1, 2.5, 1] as [number, number, number] }

  it('stops the first body that enters the zone where it stands, and lets it go at until', () => {
    const result = runProjectTest(Contacts, cargoProject(), {
      duration: 1.8,
      faults: [{ at: 0, until: 0.9, kind: 'jam', zone }],
      checks: [
        // free fall would have it at y≈1.2 by 0.6 s and on its way to the floor by 0.85 s: it is held in the zone
        { probe: { pose: { part: 'c1', axis: 'y' } }, at: 0.6, min: 1.5 },
        { probe: { pose: { part: 'c1', axis: 'y' } }, at: 0.85, min: 1.5 },
        // released, it falls on
        { probe: { pose: { part: 'c1', axis: 'y' } }, eventually: true, max: 1 },
      ],
    })
    expect(result.checks.filter((c) => !c.ok).map((c) => c.detail)).toEqual([])
  })

  it('samples a falling crate and a timed jam like a continuous observer, including adjacent steps', () => {
    const times = [0, 0.00001, 0.15, 0.15001, 0.15001, 0.51, 0.9 + 1e-10, 1.8, 3]
    for (const simHz of [60, 120] as const) {
      const p = { ...cargoProject(), simHz }
      const spec: TestSpec = { duration: 1.8, faults: [{ at: 0.25, until: 0.9, kind: 'jam', zone }], checks: [] }
      const full = new CargoSnapshots(times)
      const sampled = new CargoSnapshots(times)
      const reference = runProjectTest(Contacts, p, spec, { onFrame: full.onFrame })
      const seen: number[] = []
      const result = runProjectTestWithEngine((scene, settings) => {
        const run = new SimulationEngine(Contacts, scene, settings)
        const frame = run.world.frame.bind(run.world)
        run.world.frame = () => {
          seen.push(run.world.stepCount)
          return frame()
        }
        return run
      }, p, spec, { cargo: sampled })
      expect(result).toEqual(reference)
      expect(sampled.snapshots).toEqual(full.snapshots)
      expect(sampled.missed()).toEqual([3])
      expect(sampled.snapshots[5]!.bodies[0]!.vel).toEqual([0, 0, 0])
      expect(seen.length).toBeLessThan(simHz / 2)
    }
  })

  it('without the jam the same checks fail, so they are testing the jam', () => {
    const result = runProjectTest(Contacts, cargoProject(), {
      duration: 1.8,
      checks: [{ probe: { pose: { part: 'c1', axis: 'y' } }, at: 0.6, min: 1.5 }],
    })
    expect(result.ok).toBe(false)
  })

  it('refuses a jam that never caught anything, rather than passing on a line that never jammed', () => {
    const away = { min: [10, 0, 10] as [number, number, number], max: [11, 1, 11] as [number, number, number] }
    expect(() =>
      runProjectTest(Contacts, cargoProject(), { duration: 0.5, faults: [{ at: 0, kind: 'jam', zone: away }], checks: [{ probe: { count: {} }, at: 0.1, min: 0 }] }),
    ).toThrow(/jammed nothing/)
  })
})

// --- step rate -----------------------------------------------------------------------------------
// The runner steps at the project's physics rate (ProjectJSON.simHz), the one the editor's Play uses.
// Stepping every scene at a constant is invisible to a spec until the editor runs the same scene at
// another rate, and then the timing a test signed off on is not the timing that runs. A part that
// reports its ctx.dt makes the rate observable from a spec, with no physics in the way.

const DT_BEHAVIOR = `definePart({ joints: ['j1'], step(ctx) { ctx.writeNumber('Dt', ctx.dt) } })`

function rateProject(simHz?: 120 | 240): ProjectJSON {
  const pkg = buildPackage(
    {
      id: 'test.dt',
      name: 'Dt',
      geometry: {
        kind: 'rig',
        links: [
          { name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] },
          { name: 'arm', parent: 'base', shape: { kind: 'box', size: [0.1, 0.1, 0.1] }, offset: [0, 0.2, 0] },
        ],
        joints: [{ name: 'j1', link: 'arm', type: 'revolute', axis: [0, 1, 0], min: -1, max: 1 }],
      },
    },
    DT_BEHAVIOR,
  )
  const part = { id: 'd', type: 'part', packageId: 'test.dt', position: [0, 0, 0], rotationY: 0, params: {} } as SdkPart
  return {
    version: PROJECT_VERSION,
    name: 'Rate',
    packages: [pkg],
    scene: { version: SCENE_VERSION, parts: [part] },
    ...(simHz !== undefined ? { simHz } : {}),
  }
}

describe('runProjectTest - step rate', () => {
  afterEach(() => unregisterPackage('test.dt'))

  it("steps at the scene's rate, and a scene that names none at 60 Hz", () => {
    for (const [simHz, hz] of [[undefined, 60], [120, 120], [240, 240]] as const) {
      const result = runProjectTest(Contacts, rateProject(simHz), { duration: 0.2, checks: [{ at: 0.1, tag: 'Dt', near: 1 / hz, tolerance: 1e-9 }] })
      expect(result.checks.map((c) => c.detail)).toHaveLength(1)
      expect(result.ok, `${hz} Hz: ${result.checks[0]!.detail}`).toBe(true)
    }
  })
})

// --- scan time ----------------------------------------------------------------------------------------
// A test scans the program as Play does: at the project's scan time, else the editor's 10 ms default. A test that
// scanned once per 16.7 ms step instead passed a one-scan pulse that Play, scanning twice a step, never showed a part.
describe('runProjectTest - scan time', () => {
  afterEach(() => unregisterPackage('test.echo'))
  const counting = (stScanMs?: number): ProjectJSON => ({
    ...project(),
    stProgram: 'VAR_OUTPUT Scans : INT; END_VAR\nScans := Scans + 1;',
    ...(stScanMs !== undefined ? { stScanMs } : {}),
  })
  // whether the program scanned `scans` times (±3) in the first second
  const scanned = (p: ProjectJSON, scans: number, scanMs?: number): boolean =>
    runProjectTest(Contacts, p, { duration: 1, ...(scanMs !== undefined ? { scanMs } : {}), checks: [{ at: 1, tag: 'Scans', near: scans, tolerance: 3 }] }).ok

  it('sees a value the program holds for one scan, at the time that scan ran', () => {
    // Blip is TRUE for one 10 ms scan in five. A step is 16.7 ms, so a sample taken only after each step misses most of
    // them; a sample at each scan that changed a read value sees every one, 50 ms apart.
    const p: ProjectJSON = { ...project(), stProgram: 'VAR_OUTPUT Blip : BOOL; END_VAR\nVAR N : INT; END_VAR\nN := N + 1;\nBlip := (N MOD 5) = 0;' }
    const trace = new TraceRecorder(['Blip'])
    const result = runProjectTest(Contacts, p, { duration: 1, checks: [{ tag: 'Blip', equals: true, every: { min: 0.045, max: 0.055 }, from: 0.1 }, { tag: 'Blip', equals: true, lasts: { max: 0.011 } }] }, { trace })
    expect(result.checks.map((c) => c.ok)).toEqual([true, true])
    expect(result.checks[0]!.detail).toMatch(/came 1[89] times/)
    const row = trace.result().find((t) => t.tag === 'Blip')!
    expect(row.changes.filter((c) => c.v === true).length).toBeGreaterThanOrEqual(19)
  })

  it("scans at the project's scan time, the editor's default when it saved none, and a spec's scanMs over both", () => {
    expect(scanned(counting(), 100)).toBe(true) // 10 ms
    expect(scanned(counting(), 60)).toBe(false) // not one scan per 16.7 ms step
    expect(scanned(counting(50), 20)).toBe(true)
    expect(scanned(counting(50), 40, 25)).toBe(true)
  })
})

// --- binding by wiring -----------------------------------------------------------------------------
// A program written with controller tags that carry no direction on any of them. The parts
// give it: an eye publishes Eye, so Eye is the program's input; a belt only reads Run, so Run is its
// output, and it owns it (ctx.tagDriven). Unless the runner binds it as Play does, neither crosses.
const RELAY = `
definePart({
  joints: ['j1'],
  params: {
    enableComms: { type: 'boolean', default: true },
    inTag: { type: 'tag', dir: 'in', stType: 'BOOL', default: '' },
    outTag: { type: 'tag', dir: 'out', stType: 'BOOL', default: '' },
  },
  step(ctx) {
    const { inTag, outTag } = ctx.params
    if (!outTag) return
    ctx.writeTag(outTag, inTag ? ctx.readTag(inTag) === true : false)
    if (inTag) ctx.writeTag(outTag + 'Driven', ctx.tagDriven(inTag))
  },
})
`

function wiredProject(): ProjectJSON {
  const pkg = buildPackage(
    {
      id: 'test.relay',
      name: 'Relay',
      geometry: {
        kind: 'rig',
        links: [
          { name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] },
          { name: 'arm', parent: 'base', shape: { kind: 'box', size: [0.1, 0.1, 0.1] }, offset: [0, 0.2, 0] },
        ],
        joints: [{ name: 'j1', link: 'arm', type: 'revolute', axis: [0, 1, 0], min: -1, max: 1 }],
      },
    },
    RELAY,
  )
  const relay = (id: string, params: Record<string, unknown>): SdkPart =>
    ({ id, type: 'part', packageId: 'test.relay', position: [0, 0, 0], rotationY: 0, params: { enableComms: true, ...params } }) as SdkPart
  return {
    version: PROJECT_VERSION,
    name: 'Wired',
    packages: [pkg],
    // the eye publishes Eye (false: the test's input stands in for a box arriving); the belt reads Run
    scene: { version: SCENE_VERSION, parts: [relay('eye', { outTag: 'Eye' }), relay('belt', { inTag: 'Run', outTag: 'Belt' })] },
    stProgram: 'VAR Eye : BOOL; Run : BOOL; END_VAR\nRun := NOT Eye;',
  }
}

describe('runProjectTest - a program bound by wiring', () => {
  afterEach(() => unregisterPackage('test.relay'))

  it('derives wiring from the program declarations on every restart', () => {
    const p = wiredProject()
    const kept = new Map()
    for (const blocked of [false, true, true, false]) {
      const spec: TestSpec = {
        duration: 0.3,
        inputs: [{ at: 0.1, tag: 'Eye', value: blocked }],
        checks: [{ at: 0.25, tag: 'Belt', equals: !blocked }, { at: 0.25, tag: 'BeltDriven', equals: true }],
      }
      const run = runProjectTest(Contacts, p, spec, { kept })
      expect(run.checks.filter(c => !c.ok).map(c => c.detail)).toEqual([])
    }
    expect(kept.size).toBe(1)
  })

  it('binds plain VARs the parts are wired to, in the direction the parts give them, and owns the outputs', () => {
    const result = runProjectTest(Contacts, wiredProject(), {
      duration: 1,
      inputs: [{ at: 0.5, tag: 'Eye', value: true }],
      checks: [
        { at: 0.2, tag: 'Belt', equals: true }, // Run := NOT Eye reaches the belt
        { at: 0.2, tag: 'BeltDriven', equals: true }, // and the program owns it
        { eventually: true, within: 1, tag: 'Belt', equals: false }, // the eye gets in
      ],
    })
    expect(result.checks.map((c) => (c.ok ? 'ok' : c.detail))).toEqual(['ok', 'ok', 'ok'])
  })
})

// --- device faults ---------------------------------------------------------------------------------
// A fault names a device, and the runner finds its tags through the tag params the package declares with a
// direction. This part has both kinds: Cmd in (the program commands it), Echoed out (it reports back), plus a
// REAL input to show a dead actuator's numbers read 0 rather than false. IoFault is a program input a comms loss
// can name as its status bit.

const FAULTY = `
definePart({
  joints: ['j1'],
  params: {
    cmdTag: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Cmd' },
    echoTag: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Echoed' },
    speedTag: { type: 'tag', dir: 'in', stType: 'REAL', default: 'Speed' },
    // a second sensor, blank unless a test wires it: always TRUE
    readyTag: { type: 'tag', dir: 'out', stType: 'BOOL', default: '' },
  },
  // Raw is a fixed name, not a declared param: no fault can reach it, so it says what the device really received
  step(ctx) {
    const cmd = ctx.readTag(ctx.params.cmdTag) === true
    ctx.writeTag(ctx.params.echoTag, cmd)
    ctx.writeTag('Raw', cmd)
    if (ctx.params.readyTag) ctx.writeTag(ctx.params.readyTag, true)
  },
})
`

// Start drives the device; what the device reports comes back as Seen, so a check can tell what the PLC reads
const FAULT_PROGRAM = 'VAR_INPUT Start : BOOL; Echoed : BOOL; IoFault : BOOL; END_VAR\nVAR_OUTPUT Cmd : BOOL; Seen : BOOL; END_VAR\nCmd := Start;\nSeen := Echoed;'

function faultyPackage() {
  return buildPackage(
    {
      id: 'test.faulty',
      name: 'Faulty',
      geometry: {
        kind: 'rig',
        links: [
          { name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] },
          { name: 'arm', parent: 'base', shape: { kind: 'box', size: [0.1, 0.1, 0.1] }, offset: [0, 0.2, 0] },
        ],
        joints: [{ name: 'j1', link: 'arm', type: 'revolute', axis: [0, 1, 0], min: -1, max: 1 }],
      },
    },
    FAULTY,
  )
}

// params left empty: the tag names are the package defaults, which the fault must resolve as the sim does
function faultyPart(extra: Partial<SdkPart> = {}): SdkPart {
  return { id: 'd1', type: 'part', packageId: 'test.faulty', position: [0, 0, 0], rotationY: 0, params: {}, ...extra } as SdkPart
}

function faultyProject(parts: SdkPart[] = [faultyPart()]): ProjectJSON {
  return {
    version: PROJECT_VERSION,
    name: 'Faults',
    packages: [faultyPackage()],
    scene: { version: SCENE_VERSION, parts },
    stProgram: FAULT_PROGRAM,
  }
}

// A part with a hand state: Use toggles it, as an E-stop on a machine is struck and released, and the part reports it.
const HAND = `
let pressed = false
definePart({
  interactive: true,
  params: { stopTag: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Released' } },
  step(ctx) {
    if (ctx.used()) pressed = !pressed
    ctx.writeTag(ctx.params.stopTag, !pressed)
  },
})
`

function handProject(): ProjectJSON {
  const pkg = buildPackage({ id: 'test.hand', name: 'Hand', geometry: { kind: 'rig', links: [{ name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] }], joints: [] } }, HAND)
  const part = { id: 'stop1', type: 'part', packageId: 'test.hand', position: [0, 0, 0], rotationY: 0, params: {} } as SdkPart
  return { version: PROJECT_VERSION, name: 'Hand', packages: [pkg, faultyPackage()], scene: { version: SCENE_VERSION, parts: [part, faultyPart()] } }
}

describe('runProjectTest - an operator uses a part', () => {
  afterEach(() => {
    unregisterPackage('test.hand')
    unregisterPackage('test.faulty')
  })

  it('uses: each entry is one Use of the part at its time', () => {
    const result = runProjectTest(Contacts, handProject(), {
      duration: 1,
      uses: [
        { at: 0.3, part: 'stop1' },
        { at: 0.6, part: 'stop1' },
      ],
      checks: [
        { at: 0.2, tag: 'Released', equals: true },
        { always: true, from: 0.4, until: 0.55, tag: 'Released', equals: false },
        { at: 0.8, tag: 'Released', equals: true },
      ],
    })
    expect(result.checks.filter((c) => !c.ok).map((c) => c.detail)).toEqual([])
  })

  it('refuses a use that could do nothing', () => {
    const run = (part: string) => () => runProjectTest(Contacts, handProject(), { duration: 1, uses: [{ at: 0.3, part }], checks: [{ at: 0.5, tag: 'Released', equals: true }] })
    expect(run('nobody')).toThrow('uses[0]: no part "nobody" in the scene')
    expect(run('d1')).toThrow('uses[0]: part "d1" does not answer Use')
  })
})

// A machine with two hand devices of its own: a press on each link works that device only.
const TWO_DEVICES = `
let struck = false
let open = false
definePart({
  interactive: true,
  useLinks: { estop: true, gate: true },
  params: {
    chainTag: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Chain' },
    gateTag: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'GateClosed' },
  },
  step(ctx) {
    if (ctx.used('estop')) struck = !struck
    if (ctx.used('gate')) open = !open
    ctx.writeTag(ctx.params.chainTag, !struck)
    ctx.writeTag(ctx.params.gateTag, !open)
  },
})
`

describe('runProjectTest - a part with several hand devices', () => {
  afterEach(() => unregisterPackage('test.machine'))

  function machineProject(): ProjectJSON {
    const frame = (name: string) => ({ name, shape: { kind: 'frame' as const }, offset: [0, 0, 0] as [number, number, number] })
    const pkg = buildPackage({ id: 'test.machine', name: 'Machine', geometry: { kind: 'rig', links: [frame('base'), frame('estop'), frame('gate')], joints: [] } }, TWO_DEVICES)
    const part = { id: 'm1', type: 'part', packageId: 'test.machine', position: [0, 0, 0], rotationY: 0, params: {} } as SdkPart
    return { version: PROJECT_VERSION, name: 'Machine', packages: [pkg], scene: { version: SCENE_VERSION, parts: [part] } }
  }

  it('a use on a link reaches only that device', () => {
    const result = runProjectTest(Contacts, machineProject(), {
      duration: 1,
      uses: [
        { at: 0.2, part: 'm1', link: 'gate' },
        { at: 0.5, part: 'm1', link: 'estop' },
        { at: 0.7, part: 'm1' },
      ],
      checks: [
        { at: 0.1, tag: 'GateClosed', equals: true },
        { at: 0.1, tag: 'Chain', equals: true },
        { at: 0.4, tag: 'GateClosed', equals: false },
        { at: 0.4, tag: 'Chain', equals: true },
        { at: 0.6, tag: 'Chain', equals: false },
        // a use on the part as a whole names no device, so neither changes
        { at: 0.9, tag: 'GateClosed', equals: false },
        { at: 0.9, tag: 'Chain', equals: false },
      ],
    })
    expect(result.checks.filter((c) => !c.ok).map((c) => c.detail)).toEqual([])
  })

  it('refuses a link that is not one of the part\'s hand devices', () => {
    expect(() => runProjectTest(Contacts, machineProject(), { duration: 1, uses: [{ at: 0.3, part: 'm1', link: 'base' }], checks: [{ at: 0.5, tag: 'Chain', equals: true }] })).toThrow(
      'uses[0]: "base" is not a hand device of part "m1" (its useLinks are estop, gate)',
    )
  })
})

describe('runProjectTest - device faults', () => {
  afterEach(() => {
    unregisterPackage('test.faulty')
    unregisterPackage('test.echo')
  })

  it('faults follow the bound cells of an array parameter through the PLC and recover together', () => {
    const pkg = buildPackage({
      id: 'test.faulty', name: 'Signals',
      geometry: { kind: 'rig', links: [{ name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] }], joints: [] },
    }, `oip Panel {
      input commands: [dint; 12] = "Drive";
      output readings: [bool; 12] = "Lamp";
      for i in 0..len(commands) { write readings[i] = commands[i] > 0; }
    }`)
    registerPackage(pkg, true)
    const part: SdkPart = { id: 'panel', type: 'part', packageId: pkg.id, position: [0, 0, 0], rotationY: 0,
      params: { readings: 'Eye' } }
    const dead = resolveFaults([part], [{ kind: 'actuatorDead', at: 0, part: part.id, param: 'commands' }])
    expect(Object.keys(dead[0]!.forced)).toHaveLength(12)
    expect(dead[0]!.forced['Drive[11]']).toBe(0)
    const project: ProjectJSON = { name: 'Panel', version: PROJECT_VERSION, packages: [pkg],
      scene: { version: SCENE_VERSION, parts: [part] }, stProgram: `
        VAR_INPUT Eye : ARRAY[0..11] OF BOOL; END_VAR
        VAR_OUTPUT Drive : ARRAY[0..11] OF DINT; END_VAR
        VAR Ready : BOOL; END_VAR
        Drive[0] := 1; Drive[11] := 1;
        Ready := Eye[0] AND Eye[11];` }
    const result = runProjectTest(Contacts, project, {
      duration: 0.65,
      faults: [
        { kind: 'sensorStuck', at: 0.15, until: 0.25, part: part.id, param: 'readings', value: false },
        { kind: 'actuatorDead', at: 0.4, until: 0.5, part: part.id, param: 'commands' },
      ],
      checks: [0.1, 0.2, 0.35, 0.47, 0.6].map((at, i) => ({ at, tag: 'Ready', equals: i % 2 === 0 })),
    })
    expect(result.checks.filter(c => !c.ok)).toEqual([])
  })

  it('actuatorDead: the device stops receiving the command while the PLC still sends it, and recovers after until', () => {
    const result = runProjectTest(Contacts, faultyProject(), {
      duration: 1,
      inputs: [{ at: 0.1, tag: 'Start', value: true }],
      faults: [{ at: 0.4, until: 0.7, part: 'd1', kind: 'actuatorDead' }],
      checks: [
        { at: 0.3, tag: 'Echoed', equals: true },
        { at: 0.5, tag: 'Seen', equals: false }, // the device never got Cmd, so it reports off
        { at: 0.5, tag: 'Cmd', equals: true }, // ...while the program still commands it
        { at: 0.9, tag: 'Seen', equals: true }, // cleared: the real command reaches it again
      ],
    })
    expect(result.checks.filter((c) => !c.ok).map((c) => c.detail)).toEqual([])
  })

  it('sensorStuck: the PLC reads the stuck value though the device senses otherwise', () => {
    const result = runProjectTest(Contacts, faultyProject(), {
      duration: 0.6,
      faults: [{ at: 0.2, part: 'd1', kind: 'sensorStuck', value: true }],
      checks: [
        { at: 0.1, tag: 'Seen', equals: false },
        { at: 0.4, tag: 'Seen', equals: true }, // Start was never pressed: only the stuck wire says true
        { at: 0.4, tag: 'Echoed', equals: true }, // and a check on the device's tag reads the wire, as the PLC does
        { always: true, tag: 'Cmd', equals: false },
      ],
    })
    expect(result.checks.filter((c) => !c.ok).map((c) => c.detail)).toEqual([])
  })

  it('resolves a device to its tag keys, from the package defaults, numbers to 0', () => {
    registerPackage(faultyPackage(), true)
    const parts = [faultyPart()] as PartInstance[]
    const [dead] = resolveFaults(parts, [{ at: 0, part: 'd1', kind: 'actuatorDead' }])
    expect(dead!.side).toBe('toPart')
    expect(dead!.forced).toEqual({ Cmd: false, Speed: 0 })
    const [stuck] = resolveFaults(parts, [{ at: 0, part: 'd1', kind: 'sensorStuck', value: false }])
    expect(stuck!.side).toBe('toPlc')
    expect(stuck!.forced).toEqual({ Echoed: false })
  })

  it('refuses a fault that would act on nothing, rather than letting every check after it pass', () => {
    const spec = (part: string): TestSpec => ({ duration: 0.2, faults: [{ at: 0, part, kind: 'actuatorDead' }], checks: [{ at: 0.1, tag: 'Cmd', equals: false }] })
    expect(() => runProjectTest(Contacts, faultyProject(), spec('nope'))).toThrow(/no part "nope" in the scene/)
    // the echo part speaks tags through plain string params: no declared direction, so nothing a fault can find
    const proj = project()
    expect(() => runProjectTest(Contacts, proj, spec('e'))).toThrow(/wires no tag the actuatorDead fault can act on/)
    // a tag param left blank is not wired
    expect(() => runProjectTest(Contacts, faultyProject([faultyPart({ params: { cmdTag: '', speedTag: '' } } as Partial<SdkPart>)]), spec('d1'))).toThrow(/wires no tag/)
  })

  it('param narrows a device fault to that one tag param of the part', () => {
    registerPackage(faultyPackage(), true)
    const parts = [faultyPart({ params: { readyTag: 'Ready' } } as Partial<SdkPart>)] as PartInstance[]
    expect(resolveFaults(parts, [{ at: 0, part: 'd1', kind: 'sensorStuck', value: false }])[0]!.forced).toEqual({ Echoed: false, Ready: false })
    expect(resolveFaults(parts, [{ at: 0, part: 'd1', param: 'readyTag', kind: 'sensorStuck', value: false }])[0]!.forced).toEqual({ Ready: false })
    expect(resolveFaults(parts, [{ at: 0, part: 'd1', param: 'speedTag', kind: 'actuatorDead' }])[0]!.forced).toEqual({ Speed: 0 })
  })

  it('refuses a param the part does not declare, one of the wrong direction or type, and one left blank', () => {
    registerPackage(faultyPackage(), true)
    const parts = [faultyPart()] as PartInstance[]
    expect(() => resolveFaults(parts, [{ at: 0, part: 'd1', param: 'eyeTag', kind: 'sensorStuck', value: true }])).toThrow(
      /the part has no tag param "eyeTag" \(sensorStuck needs a BOOL tag param with dir 'out'; the part's are echoTag, readyTag\)/,
    )
    expect(() => resolveFaults(parts, [{ at: 0, part: 'd1', param: 'cmdTag', kind: 'sensorStuck', value: true }])).toThrow(/tag param "cmdTag" is not a BOOL tag param with dir 'out'/)
    expect(() => resolveFaults(parts, [{ at: 0, part: 'd1', param: 'echoTag', kind: 'actuatorDead' }])).toThrow(/the part's are cmdTag, speedTag/)
    expect(() => resolveFaults(parts, [{ at: 0, part: 'd1', param: 'readyTag', kind: 'sensorStuck', value: false }])).toThrow(/tag param "readyTag" is blank/)
  })

  it('a test input on a tag the part writes outranks the part, for the program and the checks, for the rest of the run', () => {
    const result = runProjectTest(Contacts, faultyProject(), {
      duration: 0.6,
      inputs: [{ at: 0.2, tag: 'Echoed', value: true }], // the part keeps writing FALSE: nothing commands it
      checks: [
        { at: 0.1, tag: 'Seen', equals: false },
        { from: 0.3, always: true, tag: 'Seen', equals: true },
        { from: 0.3, always: true, tag: 'Echoed', equals: true },
        { always: true, tag: 'Raw', equals: false },
      ],
    })
    expect(result.checks.filter((c) => !c.ok).map((c) => c.detail)).toEqual([])
  })

  it('a stuck sensor named by param leaves the part\'s other sensors reading what they sense', () => {
    const result = runProjectTest(Contacts, faultyProject([faultyPart({ params: { readyTag: 'Ready' } } as Partial<SdkPart>)]), {
      duration: 0.6,
      inputs: [{ at: 0.1, tag: 'Start', value: true }],
      faults: [{ at: 0.2, part: 'd1', param: 'readyTag', kind: 'sensorStuck', value: false }],
      checks: [
        { at: 0.1, tag: 'Ready', equals: true },
        { at: 0.4, tag: 'Ready', equals: false }, // the stuck one
        { at: 0.4, tag: 'Seen', equals: true }, // the other sensor still reaches the program
      ],
    })
    expect(result.checks.filter((c) => !c.ok).map((c) => c.detail)).toEqual([])
  })
})

describe('runProjectTest - comms loss', () => {
  afterEach(() => unregisterPackage('test.faulty'))

  const failures = (r: ReturnType<typeof runProjectTest>): string[] => r.checks.filter((c) => !c.ok).map((c) => c.detail)

  it('off/off on the whole network: the device gets off, the PLC reads off, the status bit tracks the loss', () => {
    const result = runProjectTest(Contacts, faultyProject(), {
      duration: 1,
      inputs: [{ at: 0.1, tag: 'Start', value: true }],
      faults: [{ at: 0.4, until: 0.7, kind: 'commsLoss', statusTag: 'IoFault' }],
      checks: [
        { at: 0.3, tag: 'Raw', equals: true },
        { at: 0.3, tag: 'IoFault', equals: false },
        { at: 0.5, tag: 'Raw', equals: false }, // the device lost its command
        { at: 0.5, tag: 'Seen', equals: false }, // and the program lost the device's answer
        { at: 0.5, tag: 'Cmd', equals: true }, // while still commanding it
        { at: 0.5, tag: 'IoFault', equals: true },
        { at: 0.9, tag: 'IoFault', equals: false },
        { at: 0.9, tag: 'Seen', equals: true }, // restored
      ],
    })
    expect(failures(result)).toEqual([])
  })

  it('hold/hold: the device keeps its last command and the program its last reading, until the link returns', () => {
    const result = runProjectTest(Contacts, faultyProject(), {
      duration: 1,
      inputs: [
        { at: 0.1, tag: 'Start', value: true },
        { at: 0.5, tag: 'Start', value: false }, // the stop is sent while nothing can hear it
      ],
      faults: [{ at: 0.4, until: 0.7, kind: 'commsLoss', inputs: 'hold', outputs: 'hold' }],
      checks: [
        { at: 0.6, tag: 'Cmd', equals: false },
        { at: 0.6, tag: 'Raw', equals: true }, // the device never heard it
        { at: 0.6, tag: 'Seen', equals: true }, // and the program still reads it running
        { at: 0.9, tag: 'Raw', equals: false },
        { at: 0.9, tag: 'Seen', equals: false },
      ],
    })
    expect(failures(result)).toEqual([])
  })

  it('a device loss touches that device only', () => {
    registerPackage(faultyPackage(), true)
    const parts = [faultyPart(), faultyPart({ id: 'd2', params: { cmdTag: 'Cmd2', echoTag: 'Echoed2', speedTag: 'Speed2' } } as Partial<SdkPart>)] as PartInstance[]
    const resolved = resolveFaults(parts, [{ at: 0, kind: 'commsLoss', part: 'd2' }])
    expect(resolved.map((r) => [r.side, r.forced])).toEqual([
      ['toPlc', { Echoed2: false }],
      ['toPart', { Cmd2: false, Speed2: 0 }],
    ])
    const network = resolveFaults(parts, [{ at: 0, kind: 'commsLoss' }])
    expect(network.map((r) => Object.keys(r.forced).sort())).toEqual([
      ['Echoed', 'Echoed2'],
      ['Cmd', 'Cmd2', 'Speed', 'Speed2'],
    ])
  })

  it('refuses a status bit the program never reads, and a network loss in a scene with no devices', () => {
    expect(() =>
      runProjectTest(Contacts, faultyProject(), { duration: 0.2, faults: [{ at: 0, kind: 'commsLoss', statusTag: 'IoFualt' }], checks: [{ at: 0.1, tag: 'Cmd', equals: false }] }),
    ).toThrow(/statusTag "IoFualt" is not an input of the program/)
    expect(() => resolveFaults([], [{ at: 0, kind: 'commsLoss' }])).toThrow(/no device in the scene wires a tag the commsLoss fault can act on/)
  })
})

// --- the forms written for robust line tests: windows, a tag on the right, passed + colour ---------------------------

describe('runProjectTest - windows, notEquals and a tag on the right-hand side', () => {
  const inputs = [{ at: 0.3, tag: 'Start', value: true }]

  it('holds Echoed to Start from 0.5 s on, and to false before the press', () => {
    const result = runProjectTest(Contacts, project(), {
      duration: 1,
      inputs,
      checks: [
        { always: true, from: 0.5, tag: 'Echoed', equals: { tag: 'Start' } },
        { always: true, until: 0.25, tag: 'Echoed', equals: false },
        { eventually: true, from: 0.3, until: 0.6, tag: 'Echoed', notEquals: false },
        { at: 0.6, tag: 'Echoed', equals: { tag: 'Cmd' } },
      ],
    })
    expect(result.checks.filter((c) => !c.ok).map((c) => c.detail)).toEqual([])
  })

  it('negative controls: a window that reaches past the press, a notEquals that is equal, a missing right-hand tag', () => {
    const result = runProjectTest(Contacts, project(), {
      duration: 1,
      inputs,
      checks: [
        { always: true, until: 0.5, tag: 'Echoed', equals: false },
        { at: 0.6, tag: 'Echoed', notEquals: { tag: 'Cmd' } },
        { always: true, tag: 'Echoed', equals: { tag: 'Cmdd' } },
      ],
    })
    expect(result.checks.map((c) => c.ok)).toEqual([false, false, false])
    expect(result.checks[0]!.detail).toMatch(/^Echoed became true at t=0\.3\d+s \(must always be = false between t=0s and t=0\.5s\)$/)
    expect(result.checks[1]!.detail).toBe('Echoed was true at t=0.6s, expected ≠ Cmd (true)')
    expect(result.checks[2]!.detail).toMatch(/^tag "Cmdd" \(the right-hand side\) never appeared \(the run did publish: Cmd, Echoed, Start\)/)
  })

  // Once every checked tag has appeared a step's sample holds the checked and traced tags alone, each looked up where
  // it is. A trace of every tag keeps every sample whole, so the two runs must agree.
  it('gives the result and the trace of whole samples from samples of the tags that are read', () => {
    const spec: TestSpec = {
      duration: 1,
      inputs,
      checks: [
        { always: true, from: 0.5, tag: 'Echoed', equals: { tag: 'Start' } },
        { always: true, until: 0.5, tag: 'Echoed', equals: false },
        { eventually: true, from: 0.3, until: 0.6, tag: 'Echoed', notEquals: false },
        { at: 0.6, tag: 'Echoed', notEquals: { tag: 'Cmd' } },
        { at: 0.2, tag: 'Start', equals: true },
      ],
    }
    const tags = ['Echoed', 'Cmd', 'Start', 'Nothing']
    const some = new TraceRecorder(tags)
    const every = new TraceRecorder('all')
    const narrow = runProjectTest(Contacts, project(), spec, { trace: some })
    const whole = runProjectTest(Contacts, project(), spec, { trace: every })
    expect(narrow).toEqual(whole)
    expect(runProjectTest(Contacts, project(), spec)).toEqual(whole)
    expect(narrow.checks.map((c) => c.ok)).toEqual([true, false, true, false, false])
    expect(some.result()).toEqual(every.result().filter((t) => tags.includes(t.tag)))
    expect(some.result().map((t) => t.tag)).toEqual(['Cmd', 'Echoed', 'Start'])
  })
})

describe('runProjectTest - passed and colour, against real physics', () => {
  afterEach(() => unregisterPackage('test.crate'))

  // the crate (red) falls from y=3; a 1 cm slab at y=1 is far thinner than one step of its fall (~10 cm at 60 Hz),
  // so only the swept test can see it go through
  const slab = { min: [-1, 1, -1] as [number, number, number], max: [1, 1.01, 1] as [number, number, number] }
  const red = (): ProjectJSON => {
    const p = cargoProject()
    ;(p.scene.parts[0] as SdkPart).params.color = '#e01010'
    return p
  }

  it('counts the crate through a slab it never stood in, by colour, and holds the count after', () => {
    const result = runProjectTest(Contacts, red(), {
      duration: 1.2,
      checks: [
        { eventually: true, probe: { passed: { zone: slab, color: 'red' } }, equals: 1 },
        { at: 1.2, probe: { passed: { zone: slab } }, equals: 1 },
        { always: true, probe: { passed: { zone: slab, color: 'red' } }, max: 1 },
        { always: true, probe: { count: { color: '#e01010' } }, equals: 1 },
        { at: 0.1, probe: { count: { color: 'red', zone: { min: [-1, 2, -1], max: [1, 4, 1] } } }, equals: 1 },
      ],
    })
    expect(result.checks.filter((c) => !c.ok).map((c) => c.detail)).toEqual([])
  })

  it('never-appeared: a colour no cargo has, and a slab off the path, fail instead of passing max 0', () => {
    const away = { min: [5, 0, 5] as [number, number, number], max: [6, 4, 6] as [number, number, number] }
    const result = runProjectTest(Contacts, red(), {
      duration: 1.2,
      checks: [
        { always: true, probe: { count: { color: 'blue' } }, max: 0 },
        { always: true, probe: { passed: { zone: away, color: 'red' } }, max: 0 },
        { always: true, probe: { passed: { zone: slab, color: 'green' } }, max: 0 },
      ],
    })
    expect(result.checks.map((c) => c.ok)).toEqual([false, false, false])
    expect(result.checks[0]!.detail).toContain('no blue cargo existed')
    expect(result.checks[1]!.detail).toContain('no cargo at all entered its zone')
  })

  it('a check on the colour that did pass fails when it should (negative control)', () => {
    const result = runProjectTest(Contacts, red(), { duration: 1.2, checks: [{ always: true, probe: { passed: { zone: slab, color: 'red' } }, max: 0 }] })
    expect(result.ok).toBe(false)
    expect(result.checks[0]!.detail).toMatch(/^passed\(red, zone .*\) became 1 at t=0\.\d+s \(must always be ≤ 0\)$/)
  })

  it('samples the same poses and passing counts with borrowed columns and retained frames', () => {
    const spec: TestSpec = { duration: 1.2, checks: [
      { eventually: true, probe: { passed: { zone: slab, color: 'red' } }, equals: 1 },
      { at: 0.5, probe: { pose: { part: 'c1', axis: 'y' } }, max: 3 },
    ] }
    const frames: Readonly<BoxFrame>[] = []
    const owned = runProjectTest(Contacts, red(), spec, { onFrame: f => frames.push(f) })
    expect(owned.ok).toBe(true)
    let tick = 0
    const borrowed = runProjectTest(Contacts, red(), spec, {
      onCargo(f) {
        const full = frames[tick++]!
        for (const key of ['simTime', 'count', 'ids', 'kinds', 'positions', 'quats'] as const) {
          expect(f[key]).toEqual(full[key])
        }
      },
    })
    expect(tick).toBe(72)
    expect(borrowed.checks).toEqual(owned.checks)
  })

  it('hands every step to onFrame, after the checks sampled it: where the cargo is, headless', () => {
    const frames: number[] = []
    let last: Readonly<BoxFrame> | null = null
    runProjectTest(Contacts, red(), { duration: 0.5, checks: [{ probe: { count: {} }, at: 0.1, min: 0 }] }, { onFrame: (f) => (frames.push(f.simTime), (last = f)) })
    expect(frames.length).toBe(30) // 0.5 s at 60 Hz
    const rows = cargoRows(last!)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ part: 'c1', kind: 'box', color: '#e01010', colorName: 'red' })
    expect(rows[0]!.pos[1]).toBeLessThan(3)
  })
})

// --- the shipped Spawner, under a program ---------------------------------------------------------------------------

describe('runProjectTest - the Spawner under a program', () => {
  const example = (dir: string) => {
    const root = new URL(`../../../examples/parts/${dir}/`, import.meta.url)
    const rig = JSON.parse(readFileSync(new URL('rig.json', root), 'utf8')) as { id: string; name: string; geometry: never }
    return buildPackage({ id: rig.id, name: rig.name, geometry: rig.geometry }, shippedBehavior(dir))
  }
  const spawnerProject = (program: string, params: Record<string, unknown>): ProjectJSON => ({
    version: PROJECT_VERSION,
    name: 'Feed',
    packages: [example('box-spawner'), example('box')],
    scene: {
      version: SCENE_VERSION,
      parts: [{ id: 'src', type: 'part', packageId: 'oip.box-spawner', position: [0, 2, 0], rotationY: 0, params: { runTag: 'Go', countTag: 'N', ...params } } as SdkPart],
    },
    stProgram: program,
  })

  it.each(['enable', 'interval'])('release=%s: a run tag the program drives FALSE spawns nothing, from the first step on', (release) => {
    const result = runProjectTest(Contacts, spawnerProject('VAR_INPUT N : DINT; END_VAR\nVAR_OUTPUT Go : BOOL; END_VAR\nGo := FALSE;', { release }), {
      duration: 0.5,
      checks: [{ always: true, tag: 'N', equals: 0 }],
    })
    expect(result.checks.filter((c) => !c.ok).map((c) => c.detail)).toEqual([])
    // and the same feed with the tag driven TRUE does spawn, so the check above is not vacuous
    const fed = runProjectTest(Contacts, spawnerProject('VAR_INPUT N : DINT; END_VAR\nVAR_OUTPUT Go : BOOL; END_VAR\nGo := TRUE;', { release }), {
      duration: 0.5,
      checks: [{ eventually: true, tag: 'N', min: 1 }],
    })
    expect(fed.checks.filter((c) => !c.ok).map((c) => c.detail)).toEqual([])
  })
})

describe('recorded actions', () => {
  afterEach(() => unregisterPackage('test.echo'))

  it('keeps same-step writes in order and releases a held value after the scheduled scan', () => {
    const result = runProjectTest(Contacts, project(), {
      duration: 1,
      actions: [
        { at: 0, type: 'writePlcVars', values: { Start: false } },
        { at: 0, type: 'forceTag', name: 'Start', value: true },
        { at: 0.2, type: 'setForces', forces: { Cmd: false } },
        { at: 0.6, type: 'setForces', forces: {} },
      ],
      checks: [
        { at: 0.15, tag: 'Echoed', equals: true },
        { at: 0.4, tag: 'Echoed', equals: false },
        { at: 0.8, tag: 'Echoed', equals: true },
      ],
    })
    expect(result.checks.map(c => c.ok)).toEqual([true, true, true])
  })

  it('rejects a stale variable or cargo target before trusting a passing assertion', () => {
    const spec = { duration: 1, checks: [{ at: 1, tag: 'Cmd', equals: false }] }
    expect(() => runProjectTest(Contacts, project(), {
      ...spec, actions: [{ at: 0, type: 'writePlcVars', values: { Missing: 1 } }],
    })).toThrow(/Missing/)
    expect(() => runProjectTest(Contacts, project(), {
      ...spec, actions: [{ at: 0, type: 'freezeBody', partId: 'e', frozen: true }],
    })).toThrow(/Missing cargo/)
  })
})

describe('runProjectTest - I/O binding rules (first scan & single-PROGRAM aliases)', () => {
  const RIG = {
    kind: 'rig' as const,
    links: [
      { name: 'base', shape: { kind: 'frame' as const }, offset: [0, 0, 0] as [number, number, number] },
      { name: 'arm', parent: 'base', shape: { kind: 'box' as const, size: [0.1, 0.1, 0.1] as [number, number, number] }, offset: [0, 0.2, 0] as [number, number, number] },
    ],
    joints: [{ name: 'j1', link: 'arm', type: 'revolute' as const, axis: [0, 1, 0] as [number, number, number], min: -1, max: 1 }],
  }
  const CLOSED = `
definePart({
  joints: ['j1'],
  params: { tag: { type: 'string', default: 'EStopOK' } },
  step(ctx) { ctx.writeTag(ctx.params.tag, true) },
})
`
  const ioPart = (id: string, packageId: string, params: Record<string, unknown>): SdkPart =>
    ({ id, type: 'part', packageId, position: [0, 0, 0], rotationY: 0, params }) as SdkPart
  const ioProject = (stProgram: string, parts: SdkPart[]): ProjectJSON => ({
    version: PROJECT_VERSION,
    name: 'IO rules',
    packages: [buildPackage({ id: 'test.closed', name: 'Closed', geometry: RIG }, CLOSED), buildPackage({ id: 'test.echo', name: 'Echo', geometry: RIG }, ECHO)],
    scene: { version: SCENE_VERSION, parts },
    stProgram,
  })
  const LINE = 'PROGRAM Line\nVAR_INPUT Start : BOOL; END_VAR\nVAR_OUTPUT Cmd : BOOL; END_VAR\nCmd := Start;\nEND_PROGRAM\n'

  afterEach(() => {
    unregisterPackage('test.closed')
    unregisterPackage('test.echo')
  })

  it('first scan reads a normally-closed input TRUE so the E-stop does not latch at t=0', () => {
    const estop = 'VAR_INPUT EStopOK : BOOL; END_VAR\nVAR_OUTPUT Tripped : BOOL; END_VAR\nIF NOT EStopOK THEN Tripped := TRUE; END_IF;\n'
    const spec: TestSpec = { duration: 0.5, checks: [{ always: true, tag: 'Tripped', equals: false }] }
    for (const scanMs of [undefined, 1]) {
      const result = runProjectTest(Contacts, ioProject(estop, [ioPart('stop', 'test.closed', { tag: 'EStopOK' })]), { ...spec, ...(scanMs !== undefined ? { scanMs } : {}) })
      expect(result.checks[0]!.ok, JSON.stringify(result.checks[0])).toBe(true)
    }
  })

  it('a program wholly inside one PROGRAM drives parts and takes inputs by bare or qualified name', () => {
    const parts = [
      ioPart('bare', 'test.echo', { inTag: 'Cmd', outTag: 'EchoBare' }),
      ioPart('qualified', 'test.echo', { inTag: 'Line.Cmd', outTag: 'EchoQualified' }),
      ioPart('start', 'test.closed', { tag: 'Start' }),
    ]
    const result = runProjectTest(Contacts, ioProject(LINE, parts), {
      duration: 0.5,
      checks: [
        { eventually: true, within: 0.5, tag: 'EchoBare', equals: true },
        { eventually: true, within: 0.5, tag: 'EchoQualified', equals: true },
        { eventually: true, within: 0.5, tag: 'Cmd', equals: true },
        { eventually: true, within: 0.5, tag: 'Line.Cmd', equals: true },
      ],
    })
    expect(result.checks.map((c) => [(c.check as { tag: string }).tag, c.ok])).toEqual([
      ['EchoBare', true],
      ['EchoQualified', true],
      ['Cmd', true],
      ['Line.Cmd', true],
    ])
    const withInput = runProjectTest(Contacts, ioProject(LINE, [ioPart('bare', 'test.echo', { inTag: 'Cmd', outTag: 'EchoBare' })]), {
      duration: 1,
      inputs: [{ at: 0.5, tag: 'Start', value: true }],
      checks: [
        { at: 0.25, tag: 'EchoBare', equals: false },
        { eventually: true, within: 1, tag: 'EchoBare', equals: true },
      ],
    })
    expect(withInput.checks.map((c) => c.ok)).toEqual([true, true])
  })
})

describe('runProjectTest - two simulated controllers', () => {
  const rig = { kind: 'rig', links: [{ name: 'body', shape: { kind: 'box', size: [0.2, 0.2, 0.2] }, offset: [0, 0.1, 0] }], joints: [], bounds: { length: 0.2, width: 0.2, top: 0.2, bottom: 0 } } as const
  const BUTTON: PartPackage = {
    format: PACKAGE_FORMAT,
    id: 't.button',
    name: 't.button',
    params: { tag: { type: 'tag', dir: 'out', stType: 'BOOL', default: '' } },
    behavior: 'definePart({ step(ctx) { if (ctx.params.tag) ctx.writeTag(ctx.params.tag, true) } })',
    geometry: rig as never,
  }
  const LAMP: PartPackage = {
    format: PACKAGE_FORMAT,
    id: 't.lamp',
    name: 't.lamp',
    params: { cmd: { type: 'tag', dir: 'in', stType: 'BOOL', default: '' }, lit: { type: 'tag', dir: 'out', stType: 'BOOL', default: '' } },
    behavior: 'definePart({ step(ctx) { if (ctx.params.lit) ctx.writeTag(ctx.params.lit, ctx.params.cmd ? ctx.readTag(ctx.params.cmd) : false) } })',
    geometry: rig as never,
  }
  const TWO_PROGRAM = `PROGRAM Line
VAR_INPUT
  Press : BOOL;
END_VAR
VAR_OUTPUT
  Lamp : BOOL;
END_VAR
Lamp := Press;
END_PROGRAM
`
  const TABLE: Controller = {
    tasks: [
      { name: 'T', intervalMs: 10, priority: 1 },
      { name: 'T2', intervalMs: 10, priority: 1, plc: 'Cell2' },
    ],
    programs: [
      { name: 'LineA', type: 'Line', task: 'T' },
      { name: 'LineB', type: 'Line', task: 'T2' },
    ],
  }
  const partAt = (id: string, packageId: string, x: number, params: Record<string, string>) =>
    ({ id, type: 'part', packageId, position: [x, 0, 0], rotationY: 0, params }) as unknown as PartInstance
  const twoProject = (cell2: ScenePlc['runsOn']) => {
    const scene: SceneJSON = {
      version: SCENE_VERSION,
      packages: [BUTTON, LAMP],
      plcs: [
        { name: 'PLC1', runsOn: 'app', protocol: 'serve', connect: true },
        { name: 'Cell2', runsOn: cell2, protocol: 'serve', connect: true },
      ],
      parts: [
        partAt('buttonA', 't.button', 0, { tag: 'LineA.Press' }),
        partAt('lampA', 't.lamp', 1, { cmd: 'LineA.Lamp', lit: 'LitA' }),
        partAt('buttonB', 't.button', 2, { tag: 'Cell2::LineB.Press' }),
        partAt('lampB', 't.lamp', 3, { cmd: 'Cell2::LineB.Lamp', lit: 'LitB' }),
      ],
    }
    return sceneToProject(scene, TWO_PROGRAM, 'Two controllers', 10, TABLE)
  }
  const spec = { duration: 0.5, checks: [{ tag: 'LitA', at: 0.4, equals: true }, { tag: 'LitB', at: 0.4, equals: true }, { tag: 'Cell2::LineB.Lamp', at: 0.4, equals: true }] }

  it("runs each controller's program instance on its own tags", () => {
    const out = runProjectTest(Contacts, twoProject('app'), spec as never)
    expect(out.checks.map((c) => [(c.check as { tag: string }).tag, c.ok])).toEqual([
      ['LitA', true],
      ['LitB', true],
      ['Cell2::LineB.Lamp', true],
    ])
  })

  it('holds a named instance on its owner and releases it without changing the other line', () => {
    const out = runProjectTest(Contacts, twoProject('app'), {
      duration: 0.6,
      actions: [
        { at: 0.1, type: 'setForces', forces: { 'LineB.Lamp': false } },
        { at: 0.4, type: 'setForces', forces: {} },
      ],
      checks: [
        { at: 0.25, tag: 'LitA', equals: true },
        { at: 0.25, tag: 'LitB', equals: false },
        { at: 0.5, tag: 'LitB', equals: true },
      ],
    })
    expect(out.checks.map(c => c.ok)).toEqual([true, true, true])
  })

  it('leaves a controller on a PLC outside the app to that PLC, so its line stays dark in a test', () => {
    const out = runProjectTest(Contacts, twoProject('plc'), spec as never)
    expect(out.checks.map((c) => [(c.check as { tag: string }).tag, c.ok])).toEqual([
      ['LitA', true],
      ['LitB', false],
      ['Cell2::LineB.Lamp', false],
    ])
  })
})

describe('runProjectTest - a drawn part that does not convey', () => {
  const SIGN_PROGRAM = `
VAR_INPUT
  Go : BOOL;
  Count : INT;
END_VAR
VAR_OUTPUT
  Lit : BOOL;
  Seen : INT;
END_VAR
Lit := Go;
Seen := Count;
`
  const SIGN_PARAMS = `params: {
    litTag: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Lit' },
    countTag: { type: 'tag', dir: 'out', stType: 'INT', default: 'Count' },
  },
  geometry(g) { return g.box([0.2, 0.2, 0.2], [0, 0.1, 0]) },`
  const SIGN_BODY = `ctx.writeNumber(ctx.params.countTag, ctx.readTag(ctx.params.litTag) ? 7 : 3)`
  const signProject = (callback: 'step' | 'react'): ProjectJSON => {
    const pkg = buildPackage(
      { id: 'test.sign', name: 'Sign', geometry: { kind: 'drawn', bounds: { length: 0.2, width: 0.2, top: 0.2 } } },
      `definePart({\n  ${SIGN_PARAMS}\n  ${callback}(ctx) { ${SIGN_BODY} },\n})`,
    )
    const part = { id: 'sign', type: 'part', packageId: 'test.sign', position: [0, 0, 0], rotationY: 0, params: {} } as SdkPart
    return { version: PROJECT_VERSION, name: 'Drawn sign', packages: [pkg], scene: { version: SCENE_VERSION, parts: [part] }, stProgram: SIGN_PROGRAM }
  }

  afterEach(() => unregisterPackage('test.sign'))

  for (const callback of ['step', 'react'] as const) {
    it(`runs its ${callback}: it writes a tag, and follows the tag it reads`, () => {
      const result = runProjectTest(Contacts, signProject(callback), {
        duration: 1,
        inputs: [{ at: 0.5, tag: 'Go', value: true }],
        checks: [
          { at: 0.4, tag: 'Seen', equals: 3 },
          { at: 0.9, tag: 'Seen', equals: 7 },
        ],
      })
      expect(result.checks.filter((c) => !c.ok).map((c) => c.detail)).toEqual([])
      expect(result.ok).toBe(true)
    })
  }
})
