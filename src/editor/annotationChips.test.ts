import { describe, expect, it } from 'vitest'
import { CHIP_STACK_STEP, chipViews, NO_VALUE, readoutText, type ChipProjection } from './annotationChips'
import { createPart } from '../core/scene/scene'
import { subtreeIds } from '../core/scene/hierarchy'
import type { AnnotationPart, PartInstance } from '../core/types'

describe('readoutText - blank is not zero', () => {
  it('prints an unreadable tag as a dash, never as 0', () => {
    // The rule the whole readout rests on. A bound tag reads 0 through a tag table when the sim is
    // stopped, no program is attached, or the name is misspelled - so the obvious implementation paints
    // a confident `0` on a note wired to nothing, which on a layout looks exactly like a stopped line.
    expect(readoutText(undefined)).toBe(NO_VALUE)
    expect(readoutText(undefined, 2, '/min')).toBe(NO_VALUE) // no unit on a blank: '-- /min' reads as a measurement
  })

  it('a published zero does print - the line really is stopped, and that is a measurement', () => {
    expect(readoutText(0)).toBe('0')
    expect(readoutText(0, 1, 'm/s')).toBe('0.0 m/s')
  })

  it('honours the authored precision and unit', () => {
    expect(readoutText(17.25, 1, '/min')).toBe('17.3 /min')
    expect(readoutText(17.25, 0)).toBe('17')
    expect(readoutText(0.5, 3, 'm')).toBe('0.500 m')
  })

  it('clamps a silly precision instead of throwing (toFixed only accepts 0..100)', () => {
    expect(readoutText(1.5, -3)).toBe('2')
    expect(readoutText(1.5, 99)).toBe('1.500000')
  })

  it('prints a BOOL as ON/OFF, with no unit - a state is not a quantity', () => {
    expect(readoutText(true, 0, 'm/s')).toBe('ON')
    expect(readoutText(false)).toBe('OFF')
  })

  it('prints NaN/Infinity as blank - a broken number must not read as a measurement', () => {
    expect(readoutText(Number.NaN)).toBe(NO_VALUE)
    expect(readoutText(Number.POSITIVE_INFINITY, 2, '%')).toBe(NO_VALUE)
  })
})

describe('chipViews', () => {
  it('stacks the notes on one point, and leaves a hidden one out of the stack', () => {
    const chip = (id: string, x: number, over: Partial<ChipProjection> = {}): ChipProjection =>
      ({ id, x, y: 200, visible: true, distance: 5, text: id, glyph: '', value: '', selected: false, ...over })
    const views = chipViews([chip('a', 100), chip('off', 100, { visible: false }), chip('b', 100), chip('elsewhere', 300), chip('c', 100)])
    expect(views.map((v) => [v.id, v.y])).toEqual([
      ['a', 200], ['b', 200 - CHIP_STACK_STEP], ['elsewhere', 200], ['c', 200 - 2 * CHIP_STACK_STEP],
    ])
  })
})

describe('the annotation part type', () => {
  it('parented to a machine, it rides in that machine\'s SUBTREE - which is what makes a note follow', () => {
    // The whole reason to prefer a parented note over a fixed coordinate. A translate drag applies to
    // `subtreeIds(selection)` (editor/controller/drag.ts), so an annotation being an ordinary part with an
    // ordinary `parent` is all it takes: move the conveyor and the note goes along, instead of staying put
    // and quietly ending up over empty floor.
    const conveyor = { ...createPart('part', 'conv1', [0, 0, 0]), packageId: 'x' } as PartInstance
    const note = { ...(createPart('annotation', 'note_1', [1, 1.2, 0]) as AnnotationPart), parent: 'conv1' }
    const parts: PartInstance[] = [conveyor, note]
    expect(subtreeIds(parts, ['conv1'])).toEqual(['conv1', 'note_1'])
    // ...and an unparented note is not carried by someone else's move
    const free = createPart('annotation', 'note_2', [6, 1.2, 4]) as AnnotationPart
    expect(subtreeIds([...parts, free], ['conv1'])).not.toContain('note_2')
  })
})
