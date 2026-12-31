import { useSyncExternalStore } from 'react'
import type { ReactElement } from 'react'
import { keymapRev, subscribeKeymap } from '../../../core/keymap'
import { activeNav, NAV_PRESETS, navRev, subscribeNav, type NavStyle } from '../../../core/navigation'
import { setNavPref } from '../../navigationPrefs'
import { withKey } from '../../keyHint'
import type { EditorState, EditorStore } from '../../store/store'
import { defineMessages, t } from '../../../core/i18n'
import { Group, Row, Switch } from './shared'

const M = defineMessages('settings', {
  mouse: 'Mouse',
  mouseStyle: 'Mouse style',
  invertZoom: 'Invert wheel zoom',
  invertZoomHint: 'reverses which way the wheel zooms; pinch is unchanged',
  orbitSelection: 'Orbit around selection',
  orbitSelectionHint: 'an orbit turns about the selected parts while they are in view',
  pilotMode: 'Pilot Mode',
  pilotPickUp: 'Pick up products',
  pilotPush: 'Collide with products',
  pilotPushHint: 'the person pushes products and blocks sensors; off, both ignore the person',
  editing: 'Editing',
  trackball: 'Trackball rotate',
  trackballHint: "free-rotate from inside the Rotate gizmo's rings",
})

/** How the mouse moves the view, and how the rotate gizmo answers a drag. */
export function NavigationCategory({ store, state }: { store: EditorStore; state: EditorState }): ReactElement {
  // the Trackball hint names its chord from the active keymap, and the Keyboard category is where that chord gets
  // rebound, so re-render on one, the way the toolbar's tooltips do
  useSyncExternalStore(subscribeKeymap, keymapRev)
  // applies live: the view reads it on the next modifier change / wheel tick (core/navigation.ts)
  useSyncExternalStore(subscribeNav, navRev)
  const nav = activeNav()
  return (
    <>
      {/* One setting, for the middle button only: CAD tools disagree on whether the middle button orbits or pans, and
          someone who has panned on it for years reads an orbit as a broken app. Labels say what happens, never which
          product it imitates. */}
      <Group title={t(M.mouse)}>
        <Row label={t(M.mouseStyle)} hint={NAV_PRESETS.find((p) => p.id === nav.style)?.hint}>
          <select
            className="setting-select"
            data-testid="setting-nav-style"
            value={nav.style}
            onChange={(e) => setNavPref({ style: e.target.value as NavStyle })}
          >
            {NAV_PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
        </Row>
        <Row label={t(M.invertZoom)} hint={t(M.invertZoomHint)}>
          <Switch testId="setting-invert-zoom" checked={nav.invertZoom} onChange={(on) => setNavPref({ invertZoom: on })} />
        </Row>
        <Row label={t(M.orbitSelection)} hint={t(M.orbitSelectionHint)}>
          <Switch testId="setting-orbit-selection" checked={nav.orbitSelection} onChange={(on) => setNavPref({ orbitSelection: on })} />
        </Row>
      </Group>
      <Group title={t(M.pilotMode)}>
        <Row label={t(M.pilotPickUp)}>
          <Switch testId="setting-pilot-pick-up" checked={state.pilotPickUp} onChange={(on) => store.setPilotPickUp(on)} />
        </Row>
        <Row label={t(M.pilotPush)} hint={t(M.pilotPushHint)}>
          <Switch testId="setting-pilot-push" checked={state.pilotPush} onChange={(on) => store.setPilotPush(on)} />
        </Row>
      </Group>
      {/* Trackball came off the viewport toolbar, where it sat beside Local Space because both are persisted toggles
          that change how a gizmo answers a drag. Local Space changes what every drag on an angled part does, while
          this decides once whether the rotate rings' interior sphere free-rotates, and on a conveyor it decides
          nothing at all (rotateYawOnly locks the tilt rings). A setting touched once belongs here. */}
      <Group title={t(M.editing)}>
        <Row label={t(M.trackball)} hint={withKey(t(M.trackballHint), 'view.trackball')}>
          <Switch checked={state.trackball} onChange={(on) => store.setTrackball(on)} />
        </Row>
      </Group>
    </>
  )
}
