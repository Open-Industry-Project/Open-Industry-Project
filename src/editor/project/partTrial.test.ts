import { describe, expect, it, vi } from 'vitest'
import type { PackageManifest, PartPackage, RigLink } from '../../core/parts/partPackage'
import { registerPackage } from '../../core/parts/partRegistry'
import { shippedParts } from '../../sim/shippedParts.node'
import { validatePart } from '../../sim/validatePart'
import { trialPart } from './partTrial'
import { trialInputs } from './partTrialInputs'
import * as scriptHost from './projectTestRunner'

const parts = shippedParts()
for (const p of parts) registerPackage(p, true)
const get = (id: string): PartPackage => parts.find((p) => p.id === id)!
const cargo = [
  { name: 'case', pkg: get('oip.box') },
  { name: 'pallet', pkg: get('oip.pallet') },
]

describe('a conveying part tried alone', () => {
  it('a roller conveyor carries a case and a pallet from its infeed end out by its outfeed end', async () => {
    const fallback = vi.spyOn(scriptHost, 'runProjectTest')
    const notes = await trialPart(get('oip.roller-conveyor'), cargo)
    expect(fallback).not.toHaveBeenCalled()
    fallback.mockRestore()
    expect(notes.map((n) => n.kind)).toEqual(['trial', 'trial'])
    for (const [i, name] of ['case', 'pallet'].entries()) {
      const text = notes[i]!.text
      expect(text).toContain(`a ${name} set on the deck "deck" at the infeed end with nothing wired rested on the deck top`)
      expect(text).toMatch(/moved [23]\.\d+ m toward \+X and left by the outfeed end after \d\.\d+ s/)
    }
  })

  it('names the solid a load ends against', async () => {
    // the same conveyor with a wall across its deck
    const roller = get('oip.roller-conveyor')
    if (roller.geometry.kind !== 'rig') throw new Error('the roller conveyor is a rig')
    const wall: RigLink = { name: 'wall', shape: { kind: 'box', size: [0.05, 0.3, 1] }, offset: [0.6, 0.15, 0] } as RigLink
    const blocked: PartPackage = { ...roller, id: 'test.blocked', geometry: { ...roller.geometry, links: [...roller.geometry.links, wall] } }
    const [first] = await trialPart(blocked, [cargo[0]!])
    expect(first!.text).toContain('ended on the deck "deck"')
    expect(first!.text).toContain('short of every outfeed')
    expect(first!.text).toMatch(/moved 1\.\d+ m toward \+X/)
    expect(first!.text).toContain('touching part (wall)')
    expect(first!.text).toContain('stalled')
  })

  it('holds one signal at a time from a program, so an interlock or a tagDriven gate does not hide a working drive', async () => {
    const belt = validatePart(
      {
        id: 'test.belt',
        name: 'Belt',
        conveyor: { surface: 'belt', speedParam: 'speed' },
        geometry: { kind: 'rig', bounds: { length: 3, width: 0.8, top: 0.1, bottom: -0.8 }, links: [{ name: 'deck', shape: { kind: 'box', size: [3, 0.04, 0.8] }, offset: [0, -0.02, 0], conveys: true }], joints: [] },
      } as unknown as PackageManifest,
      [
        'let v = 0',
        'definePart({',
        '  params: {',
        "    speed: { type: 'number', default: 0.4 },",
        "    runTag: { type: 'tag', dir: 'in', stType: 'BOOL', default: '' },",
        "    revTag: { type: 'tag', dir: 'in', stType: 'BOOL', default: '' },",
        "    lampTag: { type: 'tag', dir: 'in', stType: 'BOOL', default: '' },",
        '  },',
        '  step(ctx) {',
        '    const fwd = !!ctx.params.runTag && ctx.tagDriven(ctx.params.runTag) && ctx.readTag(ctx.params.runTag)',
        '    const rev = !!ctx.params.revTag && ctx.tagDriven(ctx.params.revTag) && ctx.readTag(ctx.params.revTag)',
        '    v = fwd === rev ? 0 : fwd ? ctx.params.speed : -ctx.params.speed',
        '    ctx.setSurfaceVelocity({ x: ctx.forward.x * v, y: 0, z: ctx.forward.z * v })',
        '  },',
        '})',
      ].join(String.fromCharCode(10)),
    )
    expect(belt.diagnostics.map((d) => d.message)).toEqual([])
    const texts = (await trialPart(belt.package!, [cargo[0]!])).map((n) => n.text)
    expect(texts).toHaveLength(3)
    expect(texts[0]).toContain('with nothing wired rested on the deck top (y = 0), did not move')
    expect(texts[1]).toMatch(/with runTag held TRUE .* moved \d\.\d+ m toward \+X/)
    expect(texts[2]).toMatch(/with revTag held TRUE .* moved \d\.\d+ m toward -X/)
  })

  it('runs a conveyor from the selected high array element without enabling its neighbors', async () => {
    const belt = validatePart({
      id: 'test.wide-belt', name: 'Wide belt',
      conveyor: { surface: 'belt', speedParam: 'speed' },
      ports: [
        { name: 'Feed', at: [-1, 0, 0], out: [-1, 0], flow: 'in', width: 0.8 },
        { name: 'Exit', at: [1, 0, 0], out: [1, 0], flow: 'out', width: 0.8 },
      ],
      geometry: { kind: 'rig', bounds: { length: 2, width: 0.8, top: 0.1, bottom: -0.8 }, joints: [],
        links: [{ name: 'deck', shape: { kind: 'box', size: [2, 0.04, 0.8] }, offset: [0, -0.02, 0], conveys: true }] },
    } as PackageManifest, `oip WideBelt {
        input drives: [bool; 10000] = "Drive";
        output permit: bool = "Permit";
        param speed: number = 1;
        write permit = drives[9999] && !drives[0];
        component surfaceDrive { speedParam: "speed", runFrom: "permit" };
      }`)
    expect(belt.diagnostics.map(d => d.message)).toEqual([])
    const pkg = belt.package!
    const { total, commands } = trialInputs(pkg)
    expect(total).toBe(10_000)
    expect(commands).toHaveLength(32)
    expect(commands[0]!.label).toBe('drives[0]')
    expect(commands.at(-1)!.label).toBe('drives[9999]')
    expect(trialInputs(pkg, 'drives[4137]').commands[0]!.source).toContain('Trial0[4137] := TRUE;')
    for (const key of ['drives', 'drives[10000]', 'drives[01]', 'drives[-1]', 'speed', 'permit'])
      expect(() => trialInputs(pkg, key)).toThrow()
    const texts = (await trialPart(pkg, [cargo[0]!], 'drives[9999]')).map(n => n.text)
    expect(texts[0]).toContain('with nothing wired rested on the deck top (y = 0), did not move')
    expect(texts[1]).toMatch(/with drives\[9999\] held TRUE .* left by the outfeed "Exit"/)
  }, 30_000)

  it('says so when no one signal moves the load', async () => {
    const roller = get('oip.roller-conveyor')
    const still: PartPackage = { ...roller, id: 'test.still', params: { ...roller.params, speed: { ...roller.params!.speed!, default: 0 } } }
    const texts = (await trialPart(still, [cargo[0]!])).map((n) => n.text)
    expect(texts[0]).toContain('did not move')
    expect(texts[texts.length - 1]).toMatch(/did not move with any one of .* held TRUE either/)
  })

  // The load comes in where cargo does, so a lane the guides pinch shorter than the deck is crossed, not skipped.
  it('runs a load into guides that pinch the lane, and one that fits between them out by the outfeed', async () => {
    const roller = get('oip.roller-conveyor')
    if (roller.geometry.kind !== 'rig') throw new Error('the roller conveyor is a rig')
    const guide = (name: string, z: number): RigLink => ({ name, shape: { kind: 'box', size: [1, 0.1, 0.02] }, offset: [0, 0.05, z] }) as RigLink
    const narrow: PartPackage = { ...roller, id: 'test.narrow', geometry: { ...roller.geometry, links: [...roller.geometry.links, guide('guideA', 0.13), guide('guideB', -0.13)] } }
    const pack = { name: 'pack', pkg: get('oip.box'), size: { length: 0.16, width: 0.22, height: 0.12 } }
    const fallback = vi.spyOn(scriptHost, 'runProjectTest')
    const texts = (await trialPart(narrow, [cargo[0]!, pack])).map((n) => n.text)
    expect(fallback).not.toHaveBeenCalled()
    fallback.mockRestore()
    expect(texts).toHaveLength(2)
    expect(texts[0]).toMatch(/^a case set on the deck "deck" at the infeed end with nothing wired .* short of every outfeed, touching part \(guideA\), in the lane of "deck"; part \(guideB\), in the lane of "deck"/)
    expect(texts[1]).toMatch(/^a pack set on the deck "deck" at the infeed end .* left by the outfeed end/)
  })

  it('does not try a load set down in a solid at the infeed', async () => {
    const roller = get('oip.roller-conveyor')
    if (roller.geometry.kind !== 'rig') throw new Error('the roller conveyor is a rig')
    const length = roller.params!.length!.default as number
    const post: RigLink = { name: 'post', shape: { kind: 'box', size: [0.1, 0.3, 0.1] }, offset: [-length / 2 + 0.2, 0.15, 0] } as RigLink
    const posted: PartPackage = { ...roller, id: 'test.posted', geometry: { ...roller.geometry, links: [...roller.geometry.links, post] } }
    const [first] = await trialPart(posted, [cargo[0]!])
    expect(first!.text).toMatch(/^a case \(.* m\) does not fit on the deck "deck" at the infeed end: set down there it stands in "post", so it was not tried\. Try the load the part is made for with --load/)
  })

  it('says a load that does not fit was not tried', async () => {
    const roller = get('oip.roller-conveyor')
    const narrow: PartPackage = { ...roller, id: 'test.narrow', params: { ...roller.params, width: { ...roller.params!.width!, default: 0.5 } } }
    const notes = await trialPart(narrow, cargo)
    expect(notes[1]!.text).toMatch(/^a pallet \(.* m\) does not fit the deck "deck" \(0.5 m wide\)/)
  })

  /** a rig whose conveying decks all run along their own +X at 0.5 m/s */
  const driven = (id: string, links: unknown[], joints: unknown[], ports: unknown[]): PartPackage => {
    const built = validatePart(
      { id, name: id, ports, geometry: { kind: 'rig', links, joints } } as unknown as PackageManifest,
      'definePart({ step(ctx) { ctx.setSurfaceSpeed(0.5) } })',
    )
    expect(built.diagnostics.map((d) => d.message)).toEqual([])
    return built.package!
  }

  // The load goes in at the infeed and across every deck to the outfeed, not onto the largest deck alone.
  it('carries the load from the infeed port along a path that turns, out by the outfeed port', async () => {
    const quarter = [0, -Math.sin(Math.PI / 4), 0, Math.cos(Math.PI / 4)]
    const pkg = driven(
      'test.ell',
      [
        { name: 'a', shape: { kind: 'box', size: [1.2, 0.04, 0.8] }, offset: [0, -0.02, 0], conveys: true },
        // the larger deck, turned to run toward +Z, with a wall on its far side to turn the load
        { name: 'b', shape: { kind: 'box', size: [2.4, 0.04, 0.8] }, offset: [1.0, -0.02, 0.8], quat: quarter, conveys: true },
        { name: 'wall', shape: { kind: 'box', size: [0.1, 0.3, 2.4] }, offset: [1.45, 0.15, 0.8] },
      ],
      [],
      [
        { name: 'Infeed', at: [-0.6, 0, 0], out: [-1, 0], flow: 'in', width: 0.8 },
        { name: 'Outfeed', at: [1.0, 0, 2.0], out: [0, 1], flow: 'out', width: 0.8 },
      ],
    )
    const [first] = await trialPart(pkg, [cargo[0]!])
    expect(first!.text).toMatch(/^a case set on the deck "a" at the infeed "Infeed" with nothing wired .* left by the outfeed "Outfeed"/)
  })

  it('tries a turntable, whose only deck turns, from its infeed', async () => {
    const pkg = driven(
      'test.turntable',
      [
        { name: 'turn', shape: { kind: 'frame' }, offset: [0, 0, 0] },
        { name: 'top', shape: { kind: 'box', size: [1.6, 0.04, 0.8] }, offset: [0, -0.02, 0], conveys: true, parent: 'turn' },
      ],
      [{ name: 'turn', link: 'turn', type: 'revolute', axis: [0, 1, 0], min: 0, max: Math.PI / 2 }],
      [
        { name: 'Infeed', at: [-0.8, 0, 0], out: [-1, 0], flow: 'in', width: 0.8 },
        { name: 'Outfeed', at: [0.8, 0, 0], out: [1, 0], flow: 'out', width: 0.8 },
        { name: 'Right', at: [0, 0, -0.8], out: [0, -1], flow: 'out', width: 0.8 },
      ],
    )
    const [first] = await trialPart(pkg, [cargo[0]!])
    expect(first!.text).toMatch(/^a case set on the deck "top" at the infeed "Infeed" with nothing wired .* left by the outfeed "Outfeed"/)
  })

  it('has nothing to say about a part with no fixed deck', async () => {
    expect(await trialPart(get('oip.fence'), cargo)).toEqual([])
    expect(await trialPart(get('oip.flex-conveyor'), cargo)).toEqual([])
  })
})
