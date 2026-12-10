import initJolt from 'jolt-physics'
import { describe, expect, it } from 'vitest'
import type { PackageManifest, PartPackage, RigLink } from '../../core/parts/partPackage'
import { registerPackage } from '../../core/parts/partRegistry'
import { shippedParts } from '../../sim/shippedParts.node'
import { validatePart } from '../../sim/validatePart'
import { trialPart } from './partTrial'

const Jolt = await initJolt()
const parts = shippedParts()
for (const p of parts) registerPackage(p, true)
const get = (id: string): PartPackage => parts.find((p) => p.id === id)!
const cargo = [
  { name: 'case', pkg: get('oip.box') },
  { name: 'pallet', pkg: get('oip.pallet') },
]

describe('a conveying part tried alone', () => {
  it('a roller conveyor carries a case and a pallet off its end', () => {
    const notes = trialPart(Jolt, get('oip.roller-conveyor'), cargo)
    expect(notes.map((n) => n.kind)).toEqual(['trial', 'trial'])
    for (const [i, name] of ['case', 'pallet'].entries()) {
      const text = notes[i]!.text
      expect(text).toContain(`a ${name} set on the deck "deck" with nothing wired rested on the deck top`)
      expect(text).toMatch(/moved [12]\.\d+ m toward \+X in 5 s/)
      expect(text).toContain('ended off the deck')
    }
  })

  it('names the solid a load ends against', () => {
    // the same conveyor with a wall across its deck
    const roller = get('oip.roller-conveyor')
    if (roller.geometry.kind !== 'rig') throw new Error('the roller conveyor is a rig')
    const wall: RigLink = { name: 'wall', shape: { kind: 'box', size: [0.05, 0.3, 1] }, offset: [0.6, 0.15, 0] } as RigLink
    const blocked: PartPackage = { ...roller, id: 'test.blocked', geometry: { ...roller.geometry, links: [...roller.geometry.links, wall] } }
    const [first] = trialPart(Jolt, blocked, [cargo[0]!])
    expect(first!.text).toContain('ended on the deck')
    expect(first!.text).toMatch(/moved 0\.\d+ m toward \+X/)
    expect(first!.text).toContain('touching part (wall)')
    expect(first!.text).toContain('stalled')
  })

  it('holds one signal at a time from a program, so an interlock or a tagDriven gate does not hide a working drive', () => {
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
    const texts = trialPart(Jolt, belt.package!, [cargo[0]!]).map((n) => n.text)
    expect(texts).toHaveLength(3)
    expect(texts[0]).toContain('with nothing wired rested on the deck top (y = 0), did not move')
    expect(texts[1]).toMatch(/with runTag held TRUE .* moved \d\.\d+ m toward \+X/)
    expect(texts[2]).toMatch(/with revTag held TRUE .* moved \d\.\d+ m toward -X/)
  })

  it('says so when no one signal moves the load', () => {
    const roller = get('oip.roller-conveyor')
    const still: PartPackage = { ...roller, id: 'test.still', params: { ...roller.params, speed: { ...roller.params!.speed!, default: 0 } } }
    const texts = trialPart(Jolt, still, [cargo[0]!]).map((n) => n.text)
    expect(texts[0]).toContain('did not move')
    expect(texts[texts.length - 1]).toMatch(/did not move with any one of .* held TRUE either/)
  })

  it('does not try a load that would stand in the guides, and tries one that fits between them', () => {
    const roller = get('oip.roller-conveyor')
    if (roller.geometry.kind !== 'rig') throw new Error('the roller conveyor is a rig')
    const guide = (name: string, z: number): RigLink => ({ name, shape: { kind: 'box', size: [1, 0.1, 0.02] }, offset: [0, 0.05, z] }) as RigLink
    const narrow: PartPackage = { ...roller, id: 'test.narrow', geometry: { ...roller.geometry, links: [...roller.geometry.links, guide('guideA', 0.13), guide('guideB', -0.13)] } }
    const box = get('oip.box')
    const sized = (length: number, width: number, height: number): PartPackage => {
      const params = { ...box.params! }
      for (const [k, v] of Object.entries({ length, width, height })) params[k] = { ...params[k]!, default: v }
      return { ...box, id: 'test.pack', params }
    }
    const texts = trialPart(Jolt, narrow, [cargo[0]!, { name: 'pack', pkg: sized(0.16, 0.22, 0.12) }]).map((n) => n.text)
    expect(texts).toHaveLength(2)
    expect(texts[0]).toMatch(/^a case \(.* m\) does not fit on the deck "deck": set on its centre it stands in "guideA", "guideB", so it was not tried\. Try the load the part is made for with --load/)
    expect(texts[1]).toContain('a pack set on the deck "deck" with nothing wired rested on the deck top')
    expect(texts[1]).toMatch(/moved \d\.\d+ m toward \+X/)
  })

  it('says a load that does not fit was not tried', () => {
    const roller = get('oip.roller-conveyor')
    const narrow: PartPackage = { ...roller, id: 'test.narrow', params: { ...roller.params, width: { ...roller.params!.width!, default: 0.5 } } }
    const notes = trialPart(Jolt, narrow, cargo)
    expect(notes[1]!.text).toMatch(/^a pallet \(.* m\) does not fit the deck "deck"/)
  })

  it('has nothing to say about a part with no fixed deck', () => {
    expect(trialPart(Jolt, get('oip.fence'), cargo)).toEqual([])
    expect(trialPart(Jolt, get('oip.flex-conveyor'), cargo)).toEqual([])
  })
})
