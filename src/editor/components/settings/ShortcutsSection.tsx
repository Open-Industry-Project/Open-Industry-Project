import { Fragment, useEffect, useState, useSyncExternalStore } from 'react'
import type { ReactElement } from 'react'
import {
  activeKeymap,
  bindingMatches,
  chordFromEvent,
  DEFAULT_KEYMAP,
  formatChord,
  isRebound,
  KEY_GROUPS,
  keyGroupLabel,
  keyHintText,
  keyLabel,
  keymapRev,
  subscribeKeymap,
  type KeyBinding,
} from '../../../core/keymap'
import { rebindAction, resetAction, resetAllActions } from '../../keymapPrefs'
import { defineMessages, t } from '../../../core/i18n'
import { tNodes } from '../../i18nNodes'
import { keepKeys, useSettingsQuery } from './shared'

const M = defineMessages('settings', {
  keysIntro:
    "Tools, snapping and fly/walk movement follow each key's {position}, so the clusters stay put on an AZERTY or QWERTZ keyboard. {ctrl} shortcuts follow the printed letter, the way every other app does it. Click a shortcut to change it.",
  position: 'position',
  alreadyBound: '{chord} is already {label}',
  restoreAll: 'Restore all defaults',
  searchShortcuts: 'Search shortcuts',
  noShortcutMatch: 'No shortcut matches “{query}”',
  pressKey: 'Press a key…',
  escapeFixed: 'Escape always means back out; it cannot be rebound',
  clickToChange: 'Click to change',
  or: 'or',
  orSep: ' or ',
  restoreDefaultFor: 'Restore default for {label}',
  defaultChords: 'Default: {chords}',
})

// ⌘/⌥ instead of Ctrl/Alt on a Mac. The keymap is headless, so the platform comes from here.
const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent)

/** the default chords for an action, for the "reset" affordance's tooltip */
function defaultChords(id: string): readonly string[] {
  return DEFAULT_KEYMAP.find((b) => b.id === id)?.keys ?? []
}

/**
 * The keyboard reference, and the keyboard editor.
 *
 * Renders the active keymap table (core/keymap.ts, via `resolveKeymap(overrides)`), the one the listeners
 * resolve against, so a chord shown here is always the chord that fires. Clicking a chord records
 * a new one.
 *
 * Three refusals, each because the alternative is a broken keyboard:
 *   - `fixed` bindings (Escape) are not editable: the handlers pre-empt Escape modally, and rebinding it
 *     would strand a user inside a drag with no way out.
 *   - a chord already used in the same mode is refused by name. Cross-mode reuse is deliberate (W is Move
 *     and fly-forward; those modes are never both live).
 *   - a bare modifier is not a chord; capture keeps waiting rather than recording Shift.
 *
 * While the sidebar search is in use, the list follows that query and its own search box steps aside.
 */
export function ShortcutsSection({
  capturing,
  setCapturing,
}: {
  capturing: string | null
  setCapturing: (id: string | null) => void
}): ReactElement {
  const keymap = useSyncExternalStore(subscribeKeymap, activeKeymap)
  useSyncExternalStore(subscribeKeymap, keymapRev)
  /** why the last attempt was refused, shown on the row that was refused */
  const [refused, setRefused] = useState<{ id: string; message: string } | null>(null)
  const [ownQuery, setOwnQuery] = useState('')
  const outer = useSettingsQuery()
  const query = outer || ownQuery
  const shown = keymap.filter((b) => bindingMatches(b, query, IS_MAC))

  // The recorder. Mounted only while a row is capturing, so the app keeps its own keyboard the rest
  // of the time. Capture phase, like the window's Esc handler: the editor controller is listening
  // for these keys too and must not act on the press being recorded.
  useEffect(() => {
    if (!capturing) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') return // the window's handler cancels the capture
      e.preventDefault()
      e.stopPropagation()
      const chord = chordFromEvent(e)
      if (!chord) return // a bare modifier: keep waiting for the key it modifies
      const clash = rebindAction(capturing, [chord])
      if (clash) {
        const other = DEFAULT_KEYMAP.find((b) => b.id === clash)
        const label = other ? keyLabel(other) : clash
        setRefused({ id: capturing, message: t(M.alreadyBound, { chord: formatChord(chord, IS_MAC), label }) })
      } else {
        setRefused(null)
      }
      setCapturing(null)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [capturing, setCapturing])

  const beginCapture = (b: KeyBinding): void => {
    if (b.fixed) return
    setRefused(null)
    setCapturing(b.id)
  }

  return (
    <div className="shortcuts-section">
      {!outer && (
        <>
          <p className="author-intro">
            {tNodes(M.keysIntro, {
              position: <strong>{t(M.position)}</strong>,
              ctrl: IS_MAC ? '⌘' : 'Ctrl', // i18n-ok: modifier key name
            })}
          </p>
          <div className="shortcuts-toolbar">
            <input
              className="shortcuts-search"
              data-testid="shortcuts-search"
              type="search"
              placeholder={t(M.searchShortcuts)}
              aria-label={t(M.searchShortcuts)}
              spellCheck={false}
              value={ownQuery}
              onChange={(e) => setOwnQuery(e.target.value)}
              onKeyDown={keepKeys}
            />
            {keymap !== DEFAULT_KEYMAP && (
              <button type="button" className="shortcuts-reset-all" onClick={() => resetAllActions()}>
                {t(M.restoreAll)}
              </button>
            )}
          </div>
          {shown.length === 0 && <p className="shortcuts-empty">{t(M.noShortcutMatch, { query: query.trim() })}</p>}
        </>
      )}
      <div className="shortcuts-groups">
        {KEY_GROUPS.map((group) => {
          const rows = shown.filter((b) => b.group === group)
          if (rows.length === 0) return null
          return (
            <section className="shortcuts-group" key={group}>
              <h3>{keyGroupLabel(group)}</h3>
              {rows.map((b) => {
                const recording = capturing === b.id
                const changed = isRebound(b.id)
                const refusal = refused?.id === b.id ? refused.message : null
                return (
                  <div className="shortcut-row" key={b.id}>
                    <span className="shortcut-text">
                      <span className="shortcut-label">{keyLabel(b)}</span>
                      {refusal ? <span className="shortcut-refused">{refusal}</span> : b.hint && <span className="shortcut-hint">{keyHintText(b)}</span>}
                    </span>
                    <span className="shortcut-keys">
                      {recording ? (
                        <span className="shortcut-recording">{t(M.pressKey)}</span>
                      ) : b.fixed ? (
                        // shown, never editable - see the header
                        <kbd className="shortcut-fixed" title={t(M.escapeFixed)}>
                          {b.keys.map((c) => formatChord(c, IS_MAC)).join(' / ')}
                        </kbd>
                      ) : (
                        <button type="button" className={`shortcut-edit${changed ? ' changed' : ''}`} title={t(M.clickToChange)} onClick={() => beginCapture(b)}>
                          {b.keys.map((chord, i) => (
                            <Fragment key={chord}>
                              {i > 0 && <span className="shortcut-or">{t(M.or)}</span>}
                              <kbd>{formatChord(chord, IS_MAC)}</kbd>
                            </Fragment>
                          ))}
                        </button>
                      )}
                      {changed && !recording && (
                        <button
                          type="button"
                          className="shortcut-revert"
                          aria-label={t(M.restoreDefaultFor, { label: keyLabel(b) })}
                          title={t(M.defaultChords, { chords: defaultChords(b.id).map((c) => formatChord(c, IS_MAC)).join(t(M.orSep)) })}
                          onClick={() => resetAction(b.id)}
                        >
                          ⟲
                        </button>
                      )}
                    </span>
                  </div>
                )
              })}
            </section>
          )
        })}
      </div>
    </div>
  )
}
