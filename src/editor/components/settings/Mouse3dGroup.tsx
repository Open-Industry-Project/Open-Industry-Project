import { useState, useSyncExternalStore } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { groupLabel, visibleCommands, type Command } from '../../commands'
import { DESKTOP_SHELL } from '../../desktop/desktopMenuBridge'
import {
  AXIS_LABELS,
  BUTTON_CODES,
  buttonLabel,
  diagnosticsText,
  hexId,
  type MotionAxis,
  type Mouse3dMode,
  type Mouse3dSettings,
} from '../../../core/mouse3d'
import { setMouse3dButton, setMouse3dPref, mouse3dRev, mouse3dSettings, subscribeMouse3d } from '../../mouse3d/prefs'
import {
  connectThreeDMouse,
  onMouse3dReveal,
  mouse3dDiagnostics,
  mouse3dStatus,
  mouse3dSupported,
  subscribeMouse3dDiagnostics,
  subscribeMouse3dStatus,
  takeMouse3dReveal,
  type Mouse3dStatus,
} from '../../mouse3d/device'
import { runMouse3d } from '../../mouse3d/lazyStart'
import { defineMessages, t, type MessageId } from '../../../core/i18n'
import { Group, Row, SearchScopeProvider, Switch, useRevealRequest, useSettingsQuery } from './shared'

const M = defineMessages('settings', {
  mouse3d: '3D mouse',
  mouse3dDevice: 'Device',
  mouse3dUnnamed: '3D mouse',
  mouse3dNone: 'No 3D mouse found. If one is plugged in, move its cap.',
  mouse3dNoneNoHid:
    'No 3D mouse found. This browser may not see one: if moving the cap does nothing, use Chrome, Edge or the desktop app.',
  mouse3dBasic: '{name}: working. Some buttons need full access.',
  mouse3dBasicNoHid: '{name}: working.',
  mouse3dFull: '{name}: connected with all buttons.',
  mouse3dUnsupported: "This browser can't use a 3D mouse. Use Chrome, Edge or the desktop app.",
  mouse3dAllowFull: 'Allow full access',
  mouse3dConnect: 'Connect…',
  mouse3dMode: 'Navigation mode',
  mouse3dModeObject: 'Object',
  mouse3dModeObjectHint: 'the scene follows the cap',
  mouse3dModeCamera: 'Camera',
  mouse3dModeCameraHint: 'you move the camera',
  mouse3dSpeed: 'Speed',
  mouse3dLockRotation: 'Lock rotation',
  mouse3dLockMovement: 'Lock movement',
  mouse3dDominant: 'Dominant axis only',
  mouse3dDominantHint: 'only the strongest push or turn moves the view',
  mouse3dInvert: 'Invert direction',
  mouse3dInvertPanX: 'Pan left and right',
  mouse3dInvertPanY: 'Pan up and down',
  mouse3dInvertZoom: 'Zoom in and out',
  mouse3dInvertTilt: 'Tilt',
  mouse3dInvertTiltHint: 'look up and down',
  mouse3dInvertSpin: 'Spin',
  mouse3dInvertSpinHint: 'turn left and right',
  mouse3dButtons: 'Buttons',
  mouse3dButtonsViews: 'Views',
  mouse3dButtonsSaved: 'Saved views',
  mouse3dButtonsSavedHint: 'Hold a button to save the view in it. Press it to go back to that view.',
  mouse3dButtonsOther: 'Other',
  mouse3dButtonsKeys: 'Keys 1-{last}',
  mouse3dFit: 'Fit to view',
  mouse3dTop: 'Top view',
  mouse3dFront: 'Front view',
  mouse3dRight: 'Right view',
  mouse3dIso: 'Isometric',
  mouse3dSavedView: 'Saved view {n}',
  mouse3dMenu: 'Menu',
  mouse3dRotationLockButton: 'Rotation lock',
  mouse3dRollButton: 'Roll',
  mouse3dKey: 'Key {n}',
  mouse3dNoAction: 'None',
  mouse3dDiagnostics: 'Diagnostics',
  mouse3dDiagNone: 'No 3D mouse is sending. Move its cap or press a button.',
  mouse3dDiagDevice: 'Device',
  mouse3dDiagId: 'Vendor and product id',
  mouse3dDiagPath: 'Connection',
  mouse3dDiagAxes: 'Axes',
  mouse3dDiagHeld: 'Buttons held',
  mouse3dDiagNoneHeld: 'none',
  mouse3dDiagReport: 'Last report id',
  mouse3dDiagNoReport: 'none (this connection has no report ids)',
  mouse3dDiagHint: 'Raw values as the device reports them. Copy the summary into an issue so a new model can be added.',
  mouse3dDiagCopy: 'Copy',
  mouse3dDiagCopied: 'Copied',
  mouse3dDriverHint:
    "If your 3D mouse's driver maps a button to a key, that key also reaches the app. Set such a button to None here, or change it in the driver's own settings.",
})

/** A device button Settings offers to assign: its name in the settings, its row label, and the name printed on its key. */
interface ButtonRow {
  name: string
  label: () => string
  cap?: string
}

const VIEW_BUTTONS: readonly ButtonRow[] = [
  { name: 'fit', label: () => t(M.mouse3dFit), cap: 'FIT' }, // i18n-ok: printed on the device
  { name: 'top', label: () => t(M.mouse3dTop), cap: 'T' }, // i18n-ok
  { name: 'front', label: () => t(M.mouse3dFront), cap: 'F' }, // i18n-ok
  { name: 'right', label: () => t(M.mouse3dRight), cap: 'R' }, // i18n-ok
  { name: 'iso1', label: () => t(M.mouse3dIso), cap: 'ISO1' }, // i18n-ok
]
const SAVED_BUTTONS: readonly ButtonRow[] = [1, 2, 3].map((n) => ({
  name: `view${n}`,
  label: () => t(M.mouse3dSavedView, { n }),
  cap: `V${n}`,
}))
const OTHER_BUTTONS: readonly ButtonRow[] = [
  { name: 'menu', label: () => t(M.mouse3dMenu), cap: 'MENU' }, // i18n-ok
  { name: 'rotationLock', label: () => t(M.mouse3dRotationLockButton) },
  { name: 'roll', label: () => t(M.mouse3dRollButton) },
]
const KEY_BUTTONS: readonly ButtonRow[] = Array.from({ length: 12 }, (_, i) => ({
  name: `key${i + 1}`,
  label: () => t(M.mouse3dKey, { n: i + 1 }),
}))

/** each button name's code as the device reports it (core BUTTON_CODES, inverted) */
const CODE_OF = new Map<string, number>(Object.entries(BUTTON_CODES).map(([code, name]) => [name, Number(code)]))

/**
 * The invert rows, in the camera's words (render/viewport/mouse3dNav.ts). Roll has none: the camera does not roll,
 * so inverting it would change nothing.
 */
const INVERT_ROWS: readonly {
  axis: MotionAxis
  label: MessageId
  hint?: MessageId
}[] = [
  { axis: 'tx', label: M.mouse3dInvertPanX },
  { axis: 'ty', label: M.mouse3dInvertPanY },
  { axis: 'tz', label: M.mouse3dInvertZoom },
  { axis: 'rx', label: M.mouse3dInvertTilt, hint: M.mouse3dInvertTiltHint },
  { axis: 'ry', label: M.mouse3dInvertSpin, hint: M.mouse3dInvertSpinHint },
]

/** The device row's sentence for each status. */
function statusText(status: Mouse3dStatus, canAsk: boolean): string {
  if (status.kind === 'unsupported') return t(M.mouse3dUnsupported)
  // a browser without WebHID sees a 3D mouse only if it lists it as a gamepad, and Firefox on Windows does not
  if (status.kind === 'none') return t(canAsk ? M.mouse3dNone : M.mouse3dNoneNoHid)
  const name = status.name || t(M.mouse3dUnnamed)
  if (status.via === 'hid') return t(M.mouse3dFull, { name })
  return t(canAsk ? M.mouse3dBasic : M.mouse3dBasicNoHid, { name })
}

/** The 3D mouse (mouse3d/device.ts): whether one is connected, how its motion moves the view, and what its buttons run.
 *  The device's menu button opens Settings on this group. */
export function Mouse3dGroup(): ReactElement {
  useSyncExternalStore(subscribeMouse3d, mouse3dRev)
  const status = useSyncExternalStore(subscribeMouse3dStatus, mouse3dStatus)
  const s = mouse3dSettings()
  const ref = useRevealRequest('input', takeMouse3dReveal, onMouse3dReveal, true)
  // every command a surface offers, by menu group; the device's own buttons run them the way the palette does
  const commands = visibleCommands({ shell: DESKTOP_SHELL })
  // WebHID can be asked for (Chromium): without it only the Gamepad API's basic path is there
  const canAsk = mouse3dSupported()
  // the Gamepad API lists codes 1..buttons only, so a button it cannot report is not offered
  const has = (b: ButtonRow): boolean =>
    status.kind !== 'connected' || status.via === 'hid' || (CODE_OF.get(b.name) ?? Infinity) <= status.buttons
  const basic = status.kind === 'connected' && status.via === 'gamepad'
  const keys = KEY_BUTTONS.filter(has)
  return (
    <Group title={t(M.mouse3d)} testId="settings-mouse3d" sectionRef={ref}>
      <Row label={t(M.mouse3dDevice)} hint={statusText(status, canAsk)}>
        {canAsk && (status.kind === 'none' || basic) ? (
          <button
            type="button"
            className={basic ? 'setting-button setting-button-primary' : 'setting-button'}
            data-testid="setting-mouse3d-connect"
            // WebHID's chooser opens only inside the click itself, so it is asked here, with the device code (already
            // loaded by this window) started beside it to adopt what is picked
            onClick={() => {
              void runMouse3d()
              void connectThreeDMouse()
            }}
          >
            {t(basic ? M.mouse3dAllowFull : M.mouse3dConnect)}
          </button>
        ) : (
          <span />
        )}
      </Row>
      {/* a key the driver types for a button arrives as an ordinary key press, beside the app's own action */}
      <p className="settings-subgroup-hint" data-testid="setting-mouse3d-driver-hint">
        {t(M.mouse3dDriverHint)}
      </p>
      <Row label={t(M.mouse3dMode)} hint={t(s.mode === 'object' ? M.mouse3dModeObjectHint : M.mouse3dModeCameraHint)}>
        <select
          className="setting-select"
          data-testid="setting-mouse3d-mode"
          value={s.mode}
          onChange={(e) => setMouse3dPref({ mode: e.target.value as Mouse3dMode })}
        >
          <option value="object">{t(M.mouse3dModeObject)}</option>
          <option value="camera">{t(M.mouse3dModeCamera)}</option>
        </select>
      </Row>
      <Row label={t(M.mouse3dSpeed)}>
        <span className="setting-control-pair">
          <input
            type="range"
            className="setting-range"
            data-testid="setting-mouse3d-speed"
            min={0.1}
            max={4}
            step={0.1}
            value={s.speed}
            onChange={(e) => setMouse3dPref({ speed: Number(e.target.value) })}
          />
          <span className="setting-path setting-range-value">{`${s.speed.toFixed(1)}×`}</span>
        </span>
      </Row>
      <Row label={t(M.mouse3dLockRotation)}>
        <Switch
          testId="setting-mouse3d-lock-rotation"
          checked={s.lockRotation}
          onChange={(on) => setMouse3dPref({ lockRotation: on })}
        />
      </Row>
      <Row label={t(M.mouse3dLockMovement)}>
        <Switch
          testId="setting-mouse3d-lock-movement"
          checked={s.lockTranslation}
          onChange={(on) => setMouse3dPref({ lockTranslation: on })}
        />
      </Row>
      <Row label={t(M.mouse3dDominant)} hint={t(M.mouse3dDominantHint)}>
        <Switch
          testId="setting-mouse3d-dominant"
          checked={s.dominant}
          onChange={(on) => setMouse3dPref({ dominant: on })}
        />
      </Row>
      {/* sub-headings inside the group, each hidden by CSS when a search leaves it no rows */}
      <SubGroup title={t(M.mouse3dInvert)}>
        {INVERT_ROWS.map(({ axis, label, hint }) => (
          <Row key={axis} label={t(label)} hint={hint && t(hint)}>
            <Switch
              testId={`setting-mouse3d-invert-${axis}`}
              checked={s.invert[axis]}
              onChange={(on) => setMouse3dPref({ invert: { ...s.invert, [axis]: on } })}
            />
          </Row>
        ))}
      </SubGroup>
      {/* a search for "buttons" shows every button row */}
      <SearchScopeProvider title={t(M.mouse3dButtons)}>
        <SubGroup title={t(M.mouse3dButtonsViews)}>
          <ButtonRows rows={VIEW_BUTTONS.filter(has)} settings={s} commands={commands} />
        </SubGroup>
        <SubGroup title={t(M.mouse3dButtonsSaved)} hint={t(M.mouse3dButtonsSavedHint)}>
          <ButtonRows rows={SAVED_BUTTONS.filter(has)} settings={s} commands={commands} />
        </SubGroup>
        <SubGroup title={t(M.mouse3dButtonsOther)}>
          <ButtonRows rows={OTHER_BUTTONS.filter(has)} settings={s} commands={commands} />
        </SubGroup>
        {keys.length > 0 && (
          <KeysDisclosure
            title={t(M.mouse3dButtonsKeys, { last: keys.length })}
            rows={keys}
            settings={s}
            commands={commands}
          />
        )}
      </SearchScopeProvider>
      <DiagnosticsDisclosure />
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
      data-testid="setting-mouse3d-keys"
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
  settings: Mouse3dSettings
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
              data-testid={`setting-mouse3d-button-${name}`}
              value={assigned}
              onChange={(e) => setMouse3dButton(name, e.target.value)}
            >
              <option value="">{t(M.mouse3dNoAction)}</option>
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

/** Raw axes, held button codes and ids of the connected device, for a bug report. Folded away: it listens only while open. */
function DiagnosticsDisclosure(): ReactElement {
  const query = useSettingsQuery()
  const [open, setOpen] = useState(false)
  const shown = open || query !== ''
  // it has no rows of its own when closed, so a search for something else leaves it out
  if (query !== '' && !t(M.mouse3dDiagnostics).toLowerCase().includes(query)) return <></>
  return (
    <details
      className="settings-disclosure settings-diagnostics"
      data-testid="setting-mouse3d-diagnostics"
      open={shown}
      onToggle={(e) => {
        if (query === '') setOpen(e.currentTarget.open)
      }}
    >
      <summary>{t(M.mouse3dDiagnostics)}</summary>
      <SearchScopeProvider title={t(M.mouse3dDiagnostics)}>{shown && <DiagnosticsBody />}</SearchScopeProvider>
    </details>
  )
}

function DiagnosticsBody(): ReactElement {
  const d = useSyncExternalStore(subscribeMouse3dDiagnostics, mouse3dDiagnostics)
  const [copied, setCopied] = useState(false)
  if (!d) {
    return (
      <p className="settings-subgroup-hint" data-testid="setting-mouse3d-diag-none">
        {t(M.mouse3dDiagNone)}
      </p>
    )
  }
  return (
    <>
      <p className="settings-subgroup-hint">{t(M.mouse3dDiagHint)}</p>
      <Row label={t(M.mouse3dDiagDevice)}>
        <span className="setting-path" data-testid="setting-mouse3d-diag-name">
          {d.name}
        </span>
      </Row>
      <Row label={t(M.mouse3dDiagId)}>
        <span className="setting-path" data-testid="setting-mouse3d-diag-id">
          {`${hexId(d.vendorId)}:${hexId(d.productId)}`}
        </span>
      </Row>
      <Row label={t(M.mouse3dDiagPath)}>
        <span className="setting-path">
          {d.via === 'hid' ? 'WebHID' : 'Gamepad API' /* i18n-ok: the browser's API names */}
        </span>
      </Row>
      <Row label={t(M.mouse3dDiagAxes)}>
        <span className="setting-path" data-testid="setting-mouse3d-diag-axes">
          {AXIS_LABELS.map((a, i) => `${a} ${d.axes[i] ?? 0}`).join('  ')}
        </span>
      </Row>
      <Row label={t(M.mouse3dDiagHeld)}>
        <span className="setting-path" data-testid="setting-mouse3d-diag-held">
          {d.held.length > 0 ? d.held.map(buttonLabel).join(', ') : t(M.mouse3dDiagNoneHeld)}
        </span>
      </Row>
      <Row label={t(M.mouse3dDiagReport)}>
        <span className="setting-path" data-testid="setting-mouse3d-diag-report">
          {d.reportId === null ? t(M.mouse3dDiagNoReport) : String(d.reportId)}
        </span>
      </Row>
      <Row label={t(M.mouse3dDiagCopy)}>
        <button
          type="button"
          className="setting-button"
          data-testid="setting-mouse3d-diag-copy"
          onClick={() => {
            void navigator.clipboard.writeText(diagnosticsText(d)).then(
              () => setCopied(true),
              () => undefined,
            )
          }}
        >
          {t(copied ? M.mouse3dDiagCopied : M.mouse3dDiagCopy)}
        </button>
      </Row>
    </>
  )
}
