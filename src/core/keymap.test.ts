import { describe, expect, it } from 'vitest'
import {
  axisKeyOf,
  findKeymapConflicts,
  keyBelongsToControl,
  matchesChord,
  resolveKeyAction,
  resolveKeymap,
  type KeyEventLike,
} from './keymap'

/** a keydown as the browser reports it. `code` is the physical key, `key` the legend under the
 *  user's layout. The two differ on anything but QWERTY, which is why the table exists. */
function press(code: string, key: string, mods: Partial<KeyEventLike> = {}): KeyEventLike {
  return { code, key, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, ...mods }
}

describe('keyBelongsToControl', () => {
  const shiftF = press('KeyF', 'F', { shiftKey: true })

  it('leaves Shift+F to the app on a checkbox, a slider or a button, and to text entry and a select', () => {
    expect(keyBelongsToControl(shiftF, { tagName: 'INPUT', type: 'checkbox' })).toBe(false)
    expect(keyBelongsToControl(shiftF, { tagName: 'INPUT', type: 'range' })).toBe(false)
    expect(keyBelongsToControl(shiftF, { tagName: 'BUTTON' })).toBe(false)
    expect(keyBelongsToControl(shiftF, { tagName: 'DIV' })).toBe(false)
    expect(keyBelongsToControl(shiftF, { tagName: 'INPUT', type: 'text' })).toBe(true)
    expect(keyBelongsToControl(shiftF, { tagName: 'TEXTAREA' })).toBe(true)
    expect(keyBelongsToControl(shiftF, { tagName: 'SELECT' })).toBe(true)
    expect(keyBelongsToControl(shiftF, { tagName: 'DIV', isContentEditable: true })).toBe(true)
  })
})

describe('resolveKeyAction - QWERTY', () => {
  it("gives ladder Replace a Mac chord, since the system takes Cmd+H for Hide", () => {
    // a Mac reports the character Option types, not the letter on the key
    expect(resolveKeyAction(press('KeyF', 'ƒ', { metaKey: true, altKey: true }), 'ladder')).toBe('ladder.replace')
    expect(resolveKeyAction(press('KeyH', 'h', { ctrlKey: true }), 'ladder')).toBe('ladder.replace')
  })

  it('matches an Alt chord by position, whatever character Alt makes the key report', () => {
    expect(matchesChord('ctrl+alt+KeyZ', press('KeyZ', 'Ω', { ctrlKey: true, altKey: true }), { match: 'logical' })).toBe(true)
    expect(matchesChord('ctrl+alt+KeyZ', press('KeyW', 'z', { ctrlKey: true, altKey: true }), { match: 'logical' })).toBe(false)
    // without Alt a logical chord still follows the legend
    expect(matchesChord('ctrl+KeyZ', press('KeyW', 'z', { ctrlKey: true }), { match: 'logical' })).toBe(true)
    // a synthetic event has no position to compare
    expect(matchesChord('ctrl+alt+KeyZ', { key: 'z', shiftKey: false, ctrlKey: true, altKey: true, metaKey: false }, { match: 'logical' })).toBe(true)
  })
})

describe('resolveKeyAction - non-QWERTY layouts', () => {
  // AZERTY: the physical W position prints Z, the A position prints Q. Comparing e.key would put a
  // French user's Move tool under Z; the table matches the physical key to prevent that.
  it('puts spatial keys under the same physical key on AZERTY', () => {
    expect(resolveKeyAction(press('KeyW', 'z'), 'editor')).toBe('tool.move')
    expect(resolveKeyAction(press('KeyQ', 'a'), 'editor')).toBe('tool.transform')
    expect(resolveKeyAction(press('KeyW', 'z'), 'fly')).toBe('fly.forward')
    expect(resolveKeyAction(press('KeyA', 'q'), 'fly')).toBe('fly.left')
    expect(resolveKeyAction(press('KeyW', 'z'), 'pilot')).toBe('pilot.forward')
  })

  // QWERTZ swaps Y and Z: the grid-snap toggle stays under the physical Y position…
  it('keeps grid snap physical on QWERTZ', () => {
    expect(resolveKeyAction(press('KeyY', 'z'), 'editor')).toBe('snap.grid')
  })

  // …but Ctrl+Z must follow the legend, like every other desktop app: on QWERTZ that is the
  // physical KeyY position.
  it('keeps undo on the printed Z', () => {
    expect(resolveKeyAction(press('KeyY', 'z', { ctrlKey: true }), 'editor')).toBe('edit.undo')
    expect(resolveKeyAction(press('KeyZ', 'y', { ctrlKey: true }), 'editor')).toBe('edit.redo')
  })
})

describe('modifier strictness', () => {
  it('separates G from Shift+G', () => {
    expect(resolveKeyAction(press('KeyG', 'g'), 'editor')).toBe('edit.sideGuards')
    expect(resolveKeyAction(press('KeyG', 'g', { shiftKey: true }), 'editor')).toBe('place.reposition')
    expect(resolveKeyAction(press('KeyG', 'g', { ctrlKey: true }), 'editor')).toBe('edit.group')
    expect(resolveKeyAction(press('KeyG', 'g', { ctrlKey: true, shiftKey: true }), 'editor')).toBe('edit.ungroup')
  })

  it('does not fire a plain binding when Alt is held', () => {
    // Alt+drag is the reposition/face-snap gesture; the tool keys must stay out of its way
    expect(resolveKeyAction(press('KeyC', 'c', { altKey: true }), 'editor')).toBeNull()
    expect(resolveKeyAction(press('KeyF', 'f', { altKey: true }), 'editor')).toBeNull()
  })

  it('matches a modifier-token chord on its own keydown', () => {
    // Shift's own press sets shiftKey; the boost binding must still resolve
    expect(resolveKeyAction({ code: 'ShiftLeft', key: 'Shift', shiftKey: true, ctrlKey: false, altKey: false, metaKey: false }, 'fly')).toBe('fly.boost')
    expect(resolveKeyAction(press('Space', ' '), 'fly')).toBe('fly.boost')
    expect(resolveKeyAction({ code: 'ShiftLeft', key: 'Shift', shiftKey: true, ctrlKey: false, altKey: false, metaKey: false }, 'pilot')).toBe('pilot.sprint')
    // the keyup carries shiftKey false, and must resolve too, or the walk keeps running
    expect(resolveKeyAction({ code: 'ShiftRight', key: 'Shift', shiftKey: false, ctrlKey: false, altKey: false, metaKey: false }, 'pilot')).toBe('pilot.sprint')
  })
})

describe('held movement keys ignore modifier state', () => {
  // Regression: strict modifier matching breaks free fly. Shift is the boost, so a boosted W
  // press carries shiftKey. The keyup of a key pressed before Shift went down carries it too,
  // which would leave the action in the held set forever and the camera stuck moving.
  it('registers movement while boosting', () => {
    expect(resolveKeyAction(press('KeyW', 'w', { shiftKey: true }), 'fly')).toBe('fly.forward')
    expect(resolveKeyAction(press('KeyA', 'a', { shiftKey: true }), 'fly')).toBe('fly.left')
    expect(resolveKeyAction(press('KeyW', 'w', { shiftKey: true }), 'pilot')).toBe('pilot.forward')
  })

  it('resolves the same action whatever the modifiers, so every keydown has a keyup', () => {
    for (const mods of [{}, { shiftKey: true }, { altKey: true }, { ctrlKey: true }, { shiftKey: true, altKey: true }]) {
      expect(resolveKeyAction(press('KeyS', 's', mods), 'fly'), JSON.stringify(mods)).toBe('fly.back')
    }
  })
})

describe('code-less events', () => {
  // A couple of e2e scripts dispatch `new KeyboardEvent('keydown', { key: 'g' })`, which carries no
  // code. Those fall back to the legend: layout-dependent, but it is the only signal present.
  it('falls back to the logical key', () => {
    const e: KeyEventLike = { key: 'g', shiftKey: false, ctrlKey: false, altKey: false, metaKey: false }
    expect(resolveKeyAction(e, 'editor')).toBe('edit.sideGuards')
  })
})

describe('modes', () => {
  it('scopes bindings to their mode', () => {
    expect(resolveKeyAction(press('KeyE', 'e'), 'editor')).toBe('tool.rotate')
    expect(resolveKeyAction(press('KeyE', 'e'), 'fly')).toBe('fly.up')
    expect(resolveKeyAction(press('KeyE', 'e'), 'pilot')).toBe('pilot.interact')
  })

  it('never resolves a fixed binding - its handler pre-empts it', () => {
    expect(resolveKeyAction(press('Escape', 'Escape'), 'editor')).toBeNull()
    expect(resolveKeyAction(press('AltLeft', 'Alt', { altKey: true }), 'editor')).toBeNull()
  })
})

describe('the axis keys', () => {
  it('pick an axis inside a gesture, where Y is not grid snap', () => {
    expect(axisKeyOf(press('KeyX', 'x'))).toBe(0)
    expect(axisKeyOf(press('KeyY', 'y'))).toBe(1)
    expect(axisKeyOf(press('KeyZ', 'z'))).toBe(2)
    expect(resolveKeyAction(press('KeyY', 'y'), 'editor')).toBe('snap.grid')
    expect(axisKeyOf(press('KeyG', 'g'))).toBeNull()
  })

  it('leave Shift and Alt to the gesture: a plane, a negative side, the face snap', () => {
    expect(axisKeyOf(press('KeyX', 'X', { shiftKey: true }))).toBe(0)
    // Option held on a Mac makes X report "≈"; the key is read by its position
    expect(axisKeyOf(press('KeyX', '≈', { altKey: true }))).toBe(0)
    expect(axisKeyOf(press('KeyZ', 'Ω', { altKey: true, shiftKey: true }))).toBe(2)
  })

  it('follow the printed letter, which names the axis, on AZERTY and QWERTZ', () => {
    // AZERTY prints Z where QWERTY has W; QWERTZ swaps Y and Z
    expect(axisKeyOf(press('KeyW', 'z'))).toBe(2)
    expect(axisKeyOf(press('KeyZ', 'w'))).toBeNull()
    expect(axisKeyOf(press('KeyY', 'z'))).toBe(2)
    expect(axisKeyOf(press('KeyZ', 'y'))).toBe(1)
  })

  it('follow a rebinding', () => {
    expect(axisKeyOf(press('KeyC', 'c'), resolveKeymap({ 'axis.x': ['KeyC'] }))).toBe(0)
  })
})

describe('the table itself', () => {
  it('has no conflicting chords within a mode', () => {
    expect(findKeymapConflicts()).toEqual([])
  })
})

describe('overrides (the rebinding seam)', () => {
  it('replaces a binding without touching the rest', () => {
    const keymap = resolveKeymap({ 'tool.move': ['KeyH'] })
    expect(resolveKeyAction(press('KeyH', 'h'), 'editor', keymap)).toBe('tool.move')
    expect(resolveKeyAction(press('KeyW', 'w'), 'editor', keymap)).toBeNull()
    expect(resolveKeyAction(press('KeyE', 'e'), 'editor', keymap)).toBe('tool.rotate')
  })

  it('refuses to remap a fixed binding', () => {
    const keymap = resolveKeymap({ 'ui.cancel': ['KeyK'] })
    expect(keymap.find((b) => b.id === 'ui.cancel')?.keys).toEqual(['Escape'])
  })
})

describe('matchesChord', () => {
  it('honours the match mode', () => {
    expect(matchesChord('KeyW', press('KeyW', 'z'))).toBe(true)
    expect(matchesChord('KeyW', press('KeyW', 'z'), { match: 'logical' })).toBe(false)
    expect(matchesChord('KeyZ', press('KeyW', 'z'), { match: 'logical' })).toBe(true)
  })

  it('lets a hold-to-act chord ignore modifier state', () => {
    // Shift+Space must keep boosting: Shift is itself one of the boost keys
    expect(matchesChord('Space', press('Space', ' ', { shiftKey: true }), { match: 'logical' })).toBe(false)
    expect(resolveKeyAction(press('Space', ' ', { shiftKey: true }), 'fly')).toBe('fly.boost')
  })
})
