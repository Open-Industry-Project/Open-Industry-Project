import { useState, useSyncExternalStore } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { groupLabel, visibleCommands, type Command } from '../../commands'
import { DESKTOP_SHELL } from '../../desktop/desktopMenuBridge'
import { BUTTON_CODES, type MotionAxis, type SpaceMouseMode, type SpaceMouseSettings } from '../../../core/spaceMouse'
import { setSpaceMouseButton, setSpaceMousePref, spaceMouseRev, spaceMouseSettings, subscribeSpaceMouse } from '../../spaceMouse/prefs'
import {
  connectThreeDMouse,
  onSpaceMouseReveal,
  spaceMouseDriverSeen,
  spaceMouseStatus,
  spaceMouseSupported,
  subscribeSpaceMouseStatus,
  takeSpaceMouseReveal,
  type SpaceMouseStatus,
} from '../../spaceMouse/device'
import { runSpaceMouse } from '../../spaceMouse/lazyStart'
import { defineMessages, t, type MessageId } from '../../../core/i18n'
import { Group, Row, SearchScopeProvider, Switch, useRevealRequest, useSettingsQuery } from './shared'

const M = defineMessages('settings', {
  spaceMouse: '3D mouse',
  spaceMouseDevice: 'Device',
  spaceMouseUnnamed: '3D mouse',
  spaceMouseNone: 'No 3D mouse found. If one is plugged in, move its cap.',
  spaceMouseNoneNoHid: 'No 3D mouse found. This browser may not see one: if moving the cap does nothing, use Chrome, Edge or the desktop app.',
  spaceMouseBasic: '{name}: working. Some buttons need full access.',
  spaceMouseBasicNoHid: '{name}: working.',
  spaceMouseFull: '{name}: connected with all buttons.',
  spaceMouseUnsupported: "This browser can't use a 3D mouse. Use Chrome, Edge or the desktop app.",
  spaceMouseAllowFull: 'Allow full access',
  spaceMouseConnect: 'Connect…',
  spaceMouseMode: 'Navigation mode',
  spaceMouseModeObject: 'Object',
  spaceMouseModeObjectHint: 'the scene follows the cap',
  spaceMouseModeCamera: 'Camera',
  spaceMouseModeCameraHint: 'you move the camera',
  spaceMouseSpeed: 'Speed',
  spaceMouseLockRotation: 'Lock rotation',
  spaceMouseLockMovement: 'Lock movement',
  spaceMouseDominant: 'Dominant axis only',
  spaceMouseDominantHint: 'only the strongest push or turn moves the view',
  spaceMouseInvert: 'Invert direction',
  spaceMouseInvertPanX: 'Pan left and right',
  spaceMouseInvertPanY: 'Pan up and down',
  spaceMouseInvertZoom: 'Zoom in and out',
  spaceMouseInvertTilt: 'Tilt',
  spaceMouseInvertTiltHint: 'look up and down',
  spaceMouseInvertSpin: 'Spin',
  spaceMouseInvertSpinHint: 'turn left and right',
  spaceMouseButtons: 'Buttons',
  spaceMouseButtonsViews: 'Views',
  spaceMouseButtonsSaved: 'Saved views',
  spaceMouseButtonsSavedHint: 'Hold a button to save the view in it. Press it to go back to that view.',
  spaceMouseButtonsOther: 'Other',
  spaceMouseButtonsKeys: 'Keys 1-{last}',
  spaceMouseFit: 'Fit to view',
  spaceMouseTop: 'Top view',
  spaceMouseFront: 'Front view',
  spaceMouseRight: 'Right view',
  spaceMouseIso: 'Isometric',
  spaceMouseSavedView: 'Saved view {n}',
  spaceMouseMenu: 'Menu',
  spaceMouseRotationLockButton: 'Rotation lock',
  spaceMouseRollButton: 'Roll',
  spaceMouseKey: 'Key {n}',
  spaceMouseNoAction: 'None',
  spaceMouseDriver: '3D mouse found through its driver. Allow access to use it.',
  spaceMouseDriverNoHid: '3D mouse found through its driver, which hides it from this browser. Use Chrome, Edge or the desktop app.',
  spaceMouseDriverKeys:
    'The 3Dconnexion driver is running. A button it turns into a key also reaches this app as that key, so set that button to None here to avoid running both.',
})

/** A device button Settings offers to assign: its name in the settings, its row label, and the name printed on its key. */
interface ButtonRow {
  name: string
  label: () => string
  cap?: string
}

const VIEW_BUTTONS: readonly ButtonRow[] = [
  { name: 'fit', label: () => t(M.spaceMouseFit), cap: 'FIT' }, // i18n-ok: printed on the device
  { name: 'top', label: () => t(M.spaceMouseTop), cap: 'T' }, // i18n-ok
  { name: 'front', label: () => t(M.spaceMouseFront), cap: 'F' }, // i18n-ok
  { name: 'right', label: () => t(M.spaceMouseRight), cap: 'R' }, // i18n-ok
  { name: 'iso1', label: () => t(M.spaceMouseIso), cap: 'ISO1' }, // i18n-ok
]
const SAVED_BUTTONS: readonly ButtonRow[] = [1, 2, 3].map((n) => ({ name: `view${n}`, label: () => t(M.spaceMouseSavedView, { n }), cap: `V${n}` }))
const OTHER_BUTTONS: readonly ButtonRow[] = [
  { name: 'menu', label: () => t(M.spaceMouseMenu), cap: 'MENU' }, // i18n-ok
  { name: 'rotationLock', label: () => t(M.spaceMouseRotationLockButton) },
  { name: 'roll', label: () => t(M.spaceMouseRollButton) },
]
const KEY_BUTTONS: readonly ButtonRow[] = Array.from({ length: 12 }, (_, i) => ({ name: `key${i + 1}`, label: () => t(M.spaceMouseKey, { n: i + 1 }) }))

/** each button name's code as the device reports it (core BUTTON_CODES, inverted) */
const CODE_OF = new Map<string, number>(Object.entries(BUTTON_CODES).map(([code, name]) => [name, Number(code)]))

/**
 * The invert rows, in the camera's words (render/viewport/spaceMouseNav.ts). Roll has none: the camera does not roll,
 * so inverting it would change nothing.
 */
const INVERT_ROWS: readonly { axis: MotionAxis; label: MessageId; hint?: MessageId }[] = [
  { axis: 'tx', label: M.spaceMouseInvertPanX },
  { axis: 'ty', label: M.spaceMouseInvertPanY },
  { axis: 'tz', label: M.spaceMouseInvertZoom },
  { axis: 'rx', label: M.spaceMouseInvertTilt, hint: M.spaceMouseInvertTiltHint },
  { axis: 'ry', label: M.spaceMouseInvertSpin, hint: M.spaceMouseInvertSpinHint },
]

/** The device row's sentence for each status. */
function statusText(status: SpaceMouseStatus, canAsk: boolean): string {
  if (status.kind === 'unsupported') return t(M.spaceMouseUnsupported)
  // a browser without WebHID sees a 3D mouse only if it lists it as a gamepad, and Firefox on Windows does not
  if (status.kind === 'none') return t(canAsk ? M.spaceMouseNone : M.spaceMouseNoneNoHid)
  if (status.kind === 'driver') return t(canAsk ? M.spaceMouseDriver : M.spaceMouseDriverNoHid)
  const name = status.name || t(M.spaceMouseUnnamed)
  if (status.via === 'hid') return t(M.spaceMouseFull, { name })
  return t(canAsk ? M.spaceMouseBasic : M.spaceMouseBasicNoHid, { name })
}

/** The 3D mouse (spaceMouse/device.ts): whether one is connected, how its motion moves the view, and what its buttons run.
 *  The device's menu button opens Settings on this group. */
export function SpaceMouseGroup(): ReactElement {
  useSyncExternalStore(subscribeSpaceMouse, spaceMouseRev)
  const status = useSyncExternalStore(subscribeSpaceMouseStatus, spaceMouseStatus)
  const s = spaceMouseSettings()
  const ref = useRevealRequest('input', takeSpaceMouseReveal, onSpaceMouseReveal, true)
  // every command a surface offers, by menu group; the device's own buttons run them the way the palette does
  const commands = visibleCommands({ shell: DESKTOP_SHELL })
  // WebHID can be asked for (Chromium): without it only the Gamepad API's basic path is there
  const canAsk = spaceMouseSupported()
  // the Gamepad API lists codes 1..buttons only, so a button it cannot report is not offered
  const has = (b: ButtonRow): boolean =>
    status.kind !== 'connected' || status.via === 'hid' || (CODE_OF.get(b.name) ?? Infinity) <= status.buttons
  const basic = status.kind === 'connected' && status.via === 'gamepad'
  const keys = KEY_BUTTONS.filter(has)
  return (
    <Group title={t(M.spaceMouse)} testId="settings-space-mouse" sectionRef={ref}>
      <Row label={t(M.spaceMouseDevice)} hint={statusText(status, canAsk)}>
        {canAsk && (status.kind === 'none' || status.kind === 'driver' || basic) ? (
          <button
            type="button"
            className={basic ? 'setting-button setting-button-primary' : 'setting-button'}
            data-testid="setting-space-mouse-connect"
            // WebHID's chooser opens only inside the click itself, so it is asked here, with the device code (already
            // loaded by this window) started beside it to adopt what is picked
            onClick={() => {
              void runSpaceMouse()
              void connectThreeDMouse()
            }}
          >
            {t(basic ? M.spaceMouseAllowFull : M.spaceMouseConnect)}
          </button>
        ) : (
          <span />
        )}
      </Row>
      <Row label={t(M.spaceMouseMode)} hint={t(s.mode === 'object' ? M.spaceMouseModeObjectHint : M.spaceMouseModeCameraHint)}>
        <select
          className="setting-select"
          data-testid="setting-space-mouse-mode"
          value={s.mode}
          onChange={(e) => setSpaceMousePref({ mode: e.target.value as SpaceMouseMode })}
        >
          <option value="object">{t(M.spaceMouseModeObject)}</option>
          <option value="camera">{t(M.spaceMouseModeCamera)}</option>
        </select>
      </Row>
      <Row label={t(M.spaceMouseSpeed)}>
        <span className="setting-control-pair">
          <input
            type="range"
            className="setting-range"
            data-testid="setting-space-mouse-speed"
            min={0.1}
            max={4}
            step={0.1}
            value={s.speed}
            onChange={(e) => setSpaceMousePref({ speed: Number(e.target.value) })}
          />
          <span className="setting-path setting-range-value">{`${s.speed.toFixed(1)}×`}</span>
        </span>
      </Row>
      <Row label={t(M.spaceMouseLockRotation)}>
        <Switch testId="setting-space-mouse-lock-rotation" checked={s.lockRotation} onChange={(on) => setSpaceMousePref({ lockRotation: on })} />
      </Row>
      <Row label={t(M.spaceMouseLockMovement)}>
        <Switch testId="setting-space-mouse-lock-movement" checked={s.lockTranslation} onChange={(on) => setSpaceMousePref({ lockTranslation: on })} />
      </Row>
      <Row label={t(M.spaceMouseDominant)} hint={t(M.spaceMouseDominantHint)}>
        <Switch testId="setting-space-mouse-dominant" checked={s.dominant} onChange={(on) => setSpaceMousePref({ dominant: on })} />
      </Row>
      {/* sub-headings inside the group, each hidden by CSS when a search leaves it no rows */}
      <SubGroup title={t(M.spaceMouseInvert)}>
        {INVERT_ROWS.map(({ axis, label, hint }) => (
          <Row key={axis} label={t(label)} hint={hint && t(hint)}>
            <Switch
              testId={`setting-space-mouse-invert-${axis}`}
              checked={s.invert[axis]}
              onChange={(on) => setSpaceMousePref({ invert: { ...s.invert, [axis]: on } })}
            />
          </Row>
        ))}
      </SubGroup>
      {/* a search for "buttons" shows every button row */}
      <SearchScopeProvider title={t(M.spaceMouseButtons)}>
        <SubGroup title={t(M.spaceMouseButtonsViews)}>
          <ButtonRows rows={VIEW_BUTTONS.filter(has)} settings={s} commands={commands} />
        </SubGroup>
        <SubGroup title={t(M.spaceMouseButtonsSaved)} hint={t(M.spaceMouseButtonsSavedHint)}>
          <ButtonRows rows={SAVED_BUTTONS.filter(has)} settings={s} commands={commands} />
        </SubGroup>
        <SubGroup title={t(M.spaceMouseButtonsOther)}>
          <ButtonRows rows={OTHER_BUTTONS.filter(has)} settings={s} commands={commands} />
        </SubGroup>
        {keys.length > 0 && <KeysDisclosure title={t(M.spaceMouseButtonsKeys, { last: keys.length })} rows={keys} settings={s} commands={commands} />}
        {/* the driver types real keystrokes for the buttons it maps to keys, so such a button would act twice */}
        {spaceMouseDriverSeen() && (
          <p className="settings-subgroup-hint" data-testid="setting-space-mouse-driver-keys">
            {t(M.spaceMouseDriverKeys)}
          </p>
        )}
      </SearchScopeProvider>
    </Group>
  )
}

/** A titled run of rows inside the group. A search for its title shows all of it. */
function SubGroup({ title, hint, children }: { title: string; hint?: string; children: ReactNode }): ReactElement {
  return (
    <div className="settings-subgroup">
      <h4>{title}</h4>
      {hint && <p className="settings-subgroup-hint">{hint}</p>}
      <SearchScopeProvider title={title}>{children}</SearchScopeProvider>
    </div>
  )
}

/** The numbered keys, folded away until opened: most people never assign them. A search opens it, so a match shows. */
function KeysDisclosure({ title, ...rest }: { title: string } & ButtonRowsProps): ReactElement {
  const query = useSettingsQuery()
  const [open, setOpen] = useState(false)
  return (
    <details
      className="settings-subgroup settings-disclosure"
      data-testid="setting-space-mouse-keys"
      open={open || query !== ''}
      onToggle={(e) => {
        if (query === '') setOpen(e.currentTarget.open)
      }}
    >
      <summary>{title}</summary>
      <SearchScopeProvider title={title}>
        <ButtonRows {...rest} />
      </SearchScopeProvider>
    </details>
  )
}

interface ButtonRowsProps {
  rows: readonly ButtonRow[]
  settings: SpaceMouseSettings
  commands: readonly Command[]
}

/** One row per button: the command it runs, chosen from every command by menu group. */
function ButtonRows({ rows, settings, commands }: ButtonRowsProps): ReactElement {
  const groups = [...new Set(commands.map((c) => c.group))]
  return (
    <>
      {rows.map(({ name, label, cap }) => {
        const assigned = settings.buttons[name] ?? ''
        const known = assigned === '' || commands.some((c) => c.id === assigned)
        return (
          <Row key={name} label={label()} keyCap={cap}>
            <select
              className="setting-select"
              data-testid={`setting-space-mouse-button-${name}`}
              value={assigned}
              onChange={(e) => setSpaceMouseButton(name, e.target.value)}
            >
              <option value="">{t(M.spaceMouseNoAction)}</option>
              {/* an id no command answers to (renamed since, or desktop-only here) stays visible rather than reading as None */}
              {!known && <option value={assigned}>{assigned}</option>}
              {groups.map((g) => (
                <optgroup key={g} label={groupLabel(g)}>
                  {commands
                    .filter((c) => c.group === g)
                    .map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.label}
                      </option>
                    ))}
                </optgroup>
              ))}
            </select>
          </Row>
        )
      })}
    </>
  )
}
