// A controller edit that renames tags follows the rename through the scene's wiring (controllerRewire.ts):
// a part's tag parameters move, wherever the part sits in the tree, and a scene nothing was wired into
// produces no commit at all.

import initContacts from '../../sim/contactModule'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { registerPackage, unregisterPackage } from '../../core/parts/partRegistry'
import { createPart } from '../../core/scene/scene'
import { SCENE_VERSION } from '../../core/types'
import type { PartInstance, SceneJSON, SdkPart } from '../../core/types'
import { buildPackage } from '../../sim/buildPackage'
import { rewireTags } from './controllerRewire'
import { planTagRename, testsNamingTag } from './tagRename'

await initContacts()

const TAGGED = `
definePart({
  joints: ['j1'],
  params: { cmd: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Cmd' }, label: { type: 'string', default: 'Motor' } },
  step(ctx) {},
})
`

function part(id: string, params: Record<string, unknown>, extra: Partial<PartInstance> = {}): PartInstance {
  return { id, type: 'part', packageId: 'test.tagged', position: [0, 0, 0], rotationY: 0, params, ...extra } as SdkPart
}

describe('rewiring the scene after tags are renamed', () => {
  beforeAll(() => {
    registerPackage(
      buildPackage(
        {
          id: 'test.tagged',
          name: 'Tagged',
          geometry: {
            kind: 'rig',
            links: [
              { name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] },
              { name: 'arm', parent: 'base', shape: { kind: 'box', size: [0.1, 0.1, 0.1] }, offset: [0, 0.2, 0] },
            ],
            joints: [{ name: 'j1', link: 'arm', type: 'revolute', axis: [0, 1, 0], min: -1, max: 1 }],
          },
        },
        TAGGED,
      ),
      true,
    )
  })
  afterAll(() => unregisterPackage('test.tagged'))

  const renames = [{ from: 'Motor', to: 'Main.Motor' }]

  it("points a part's tag parameter at the new name, and leaves its other text alone", () => {
    const scene: SceneJSON = { version: SCENE_VERSION, parts: [part('a', { cmd: 'Motor', label: 'Motor' })] }
    const out = rewireTags(scene, renames)
    expect(out?.parts).toEqual(['a'])
    expect((out!.scene.parts[0] as SdkPart).params).toEqual({ cmd: 'Main.Motor', label: 'Motor' })
  })

  it('rewires a part inside a group like any other: a tag name means the same thing at every depth', () => {
    const cell = createPart('group', 'cell', [0, 0, 0]) as PartInstance
    const scene: SceneJSON = { version: SCENE_VERSION, parts: [cell, part('inside', { cmd: 'Motor' }, { parent: 'cell' })] }
    expect(rewireTags(scene, renames)?.parts).toEqual(['inside'])
  })

  it('keeps the suffix of a renamed IEC path and prefers the most specific match', () => {
    const tags = [
      'Motor', 'Motor[9999]', 'motor[2,-1].Drive.Ready', 'Motor[3].Status.7', 'Motor[3].Status.0',
      'Panel::Main.Motor[-4].Drive[0].Ready', 'Panel::Main.Motor',
      'MotorAux', 'Motor[bad]', 'Motor[0]Extra', 'Motor.', 'Main.Motor[0]', 'Other::Main.Motor',
      'panel::Main.Motor[0]', 'Panel::Main.MotorSpeed', 'Parent.Motor',
    ]
    const scene: SceneJSON = { version: SCENE_VERSION, parts: tags.map((cmd, i) => part(String(i), { cmd })) }
    const result = rewireTags(scene, [
      ...renames,
      { from: 'Motor[3].Status', to: 'Flags' },
      { from: 'Motor[3].Status.0', to: 'Alarm' },
      { from: 'Panel::Main.Motor', to: 'Panel::Main.Axis' },
    ])!
    expect(result.parts).toEqual(['0', '1', '2', '3', '4', '5', '6'])
    expect(result.scene.parts.map(p => (p as SdkPart).params.cmd)).toEqual([
      'Main.Motor', 'Main.Motor[9999]', 'Main.Motor[2,-1].Drive.Ready', 'Flags.7', 'Alarm',
      'Panel::Main.Axis[-4].Drive[0].Ready', 'Panel::Main.Axis',
      ...tags.slice(7),
    ])
    expect(result.scene.parts[7]).toBe(scene.parts[7])
  })

  it('moves an implicit default but leaves an explicitly disconnected field alone', () => {
    const scene: SceneJSON = { version: SCENE_VERSION, parts: [part('default', {}), part('off', { cmd: '' })] }
    const result = rewireTags(scene, [{ from: 'Cmd', to: 'Start' }])!
    expect(result.parts).toEqual(['default'])
    expect((result.scene.parts[0] as SdkPart).params.cmd).toBe('Start')
  })

  it('plans a CLI rename across program instances, linked endpoints and indexed test references', () => {
    const source = 'PROGRAM Cell\nVAR_OUTPUT Eye : ARRAY[0..9999] OF BOOL; END_VAR\nEye[9999] := TRUE;\nEND_PROGRAM'
    const controller = {
      programs: ['A', 'B'].map(name => ({ name, type: 'Cell' })), tasks: [],
      links: [{ from: 'A.Eye[9999]', to: 'B.Eye[12]' }, { from: 'A.EyeLevel', to: 'C.Eye[10]' }],
    }
    const scene: SceneJSON = { version: SCENE_VERSION, parts: [
      part('left', { cmd: 'A.Eye[9999]' }), part('right', { cmd: 'B.Eye' }), part('other', { cmd: 'Eye[9999]' }),
    ] }
    const plan = planTagRename(scene, source, controller, 10, 'Cell', 'eye', 'Beam')
    if (plan.error !== null) throw Error(plan.error)
    expect(plan.source).toContain('Beam[9999] := TRUE')
    expect(plan.parts).toEqual(['left', 'right'])
    expect(plan.scene!.parts.map(p => (p as SdkPart).params.cmd)).toEqual(['A.Beam[9999]', 'B.Beam', 'Eye[9999]'])
    expect(plan.controller!.links).toEqual([{ from: 'A.Beam[9999]', to: 'B.Beam[12]' }, controller.links[1]])
    const tests = [
      { name: 'last cell', checks: [{ tag: 'A.Eye[9999]' }] },
      { name: 'B.Eye', checks: [{ tag: 'A.EyeLevel' }] },
    ]
    expect(testsNamingTag(tests, plan.oldNames)).toEqual(['last cell'])
  })

  it('renames a record array on one PLC without moving the same path on another', () => {
    const source = `TYPE Lane : STRUCT Ready : BOOL; END_STRUCT; END_TYPE
PROGRAM Cell
VAR_OUTPUT Lanes : ARRAY[0..31] OF Lane; END_VAR
Lanes[31].Ready := TRUE;
END_PROGRAM`
    const controller = {
      programs: [], tasks: [],
      devices: ['East', 'West'].map(name => ({
        name, source, scanMs: 10, tasks: [], programs: [{ name: 'Main', type: 'Cell' }],
      })),
      links: [{ from: 'East::Main.Lanes[31].Ready', to: 'West::Main.Lanes[31].Ready' }],
    }
    const scene: SceneJSON = { version: SCENE_VERSION, parts: [
      part('east', { cmd: 'East::Main.Lanes[31].Ready' }), part('west', { cmd: 'West::Main.Lanes[31].Ready' }),
      part('project', { cmd: 'Main.Lanes[31].Ready' }),
    ] }
    const plan = planTagRename(scene, '', controller, 10, 'Cell', 'Lanes', 'Bays', 'East')
    if (plan.error !== null) throw Error(plan.error)
    expect(plan.parts).toEqual(['east'])
    expect((plan.scene!.parts[0] as SdkPart).params.cmd).toBe('East::Main.Bays[31].Ready')
    expect(plan.controller!.links).toEqual([{ from: 'East::Main.Bays[31].Ready', to: 'West::Main.Lanes[31].Ready' }])
    expect(plan.controller!.devices![0]!.source).toContain('Bays[31].Ready := TRUE')
    expect(plan.controller!.devices![1]!.source).toBe(source)
  })

  it('has nothing to commit when no part was wired to a renamed tag', () => {
    expect(rewireTags({ version: SCENE_VERSION, parts: [part('a', { cmd: 'Conveyor' })] }, renames)).toBeNull()
    expect(rewireTags({ version: SCENE_VERSION, parts: [part('a', { cmd: 'Motor' })] }, [])).toBeNull()
  })
})
