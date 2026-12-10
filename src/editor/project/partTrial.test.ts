import initJolt from 'jolt-physics'
import { describe, expect, it } from 'vitest'
import type { PartPackage, RigLink } from '../../core/parts/partPackage'
import { registerPackage } from '../../core/parts/partRegistry'
import { shippedParts } from '../../sim/shippedParts.node'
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
