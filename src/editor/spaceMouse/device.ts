// The 3D mouse: finds the device, reads it and hands its motion and buttons on. Motion goes to the view
// (IRenderView.setSpaceMouseMotion), buttons run the commands Settings assigns them (commands.ts). Parsing and
// calibration are core/spaceMouse.ts; this module only owns the browser's device and the app's wiring.
//
// Two paths feed the same pipeline. WebHID (Chromium: Chrome, Edge, the desktop app) reads every button but needs a
// one-time permission. The Gamepad API (gamepad.ts) needs none but lists only 31 buttons. A gamepad whose vendor and
// product match an open WebHID device is ignored, so the device never moves the view twice. With neither API the
// status reads 'unsupported' and nothing runs.
//
// With the vendor's driver running, the Gamepad API lists the driver's virtual pad instead of the device. It is never
// read; it only tells that a 3D mouse is there, so the status reads 'driver' and WebHID access is offered.

import {
  buttonEdges,
  buttonName,
  INITIAL_SPACE_MOUSE_STATE,
  isThreeDMouse,
  parseReport,
  THREE_D_MOUSE_FILTERS,
  toMotion,
  type SpaceMouseState,
} from '../../core/spaceMouse'
import { defineMessages, t } from '../../core/i18n'
import type { IRenderView } from '../../render/api'
import type { EditorStore } from '../store/store'
import { ButtonTracker, motionAllowed, type ButtonAction } from './buttons'
import { GamepadSource, gamepadsSupported, type PadFrame } from './gamepad'
import { fullAccessAsked, initSpaceMousePrefs, rememberFullAccessAsked, setSpaceMousePref, spaceMouseSettings } from './prefs'
import { restoreViewSlot, saveViewSlot } from './savedViews'
import { installWheelGuard, WheelMotion } from './wheelGuard'

// The slice of WebHID used here. TypeScript's DOM lib has no WebHID types.
interface HidInputReportEvent extends Event {
  readonly device: HidDevice
  readonly reportId: number
  readonly data: DataView
}
interface HidDevice extends EventTarget {
  readonly opened: boolean
  readonly vendorId: number
  readonly productId: number
  readonly productName: string
  open(): Promise<void>
  close(): Promise<void>
}
interface HidConnectionEvent extends Event {
  readonly device: HidDevice
}
interface Hid extends EventTarget {
  getDevices(): Promise<HidDevice[]>
  requestDevice(options: { filters: readonly object[] }): Promise<HidDevice[]>
}

function hid(): Hid | null {
  return typeof navigator !== 'undefined' && 'hid' in navigator ? ((navigator as { hid?: Hid }).hid ?? null) : null
}

const M = defineMessages('spaceMouse', {
  noticeTitle: '3D mouse found',
  noticeMessage: 'It moves the view now. Allow full access for all its buttons?',
  noticeAllow: 'Allow',
  noticeDriverMessage: 'Its driver hides it from the browser. Allow access to use it here?',
})

/**
 * `name` is the device's product name, '' when it gives none. `via`: 'hid' reads every button (full), 'gamepad'
 * only the `buttons` the Gamepad API lists (basic). 'driver': only the vendor driver's virtual pad is listed, so a 3D
 * mouse is there but nothing reads it until WebHID access is allowed.
 */
export type SpaceMouseStatus =
  | { kind: 'unsupported' }
  | { kind: 'none' }
  | { kind: 'driver' }
  | { kind: 'connected'; via: 'hid'; name: string }
  | { kind: 'connected'; via: 'gamepad'; name: string; buttons: number }

function idleStatus(): SpaceMouseStatus {
  return hid() || gamepadsSupported() ? { kind: 'none' } : { kind: 'unsupported' }
}

let status: SpaceMouseStatus = idleStatus()
/** the vendor driver's virtual pad was listed in this load */
let driverSeen = false

/** The vendor's driver is running: its pad was listed. Settings warns that the driver also types keys for buttons. */
export function spaceMouseDriverSeen(): boolean {
  return driverSeen
}
const statusListeners = new Set<() => void>()

function setStatus(next: SpaceMouseStatus): void {
  status = next
  for (const l of statusListeners) l()
}

/** useSyncExternalStore pair: the status object is replaced on each change. */
export function spaceMouseStatus(): SpaceMouseStatus {
  return status
}
export function subscribeSpaceMouseStatus(fn: () => void): () => void {
  statusListeners.add(fn)
  return () => statusListeners.delete(fn)
}

/** WebHID is there, so connectThreeDMouse can ask for full access. */
export function spaceMouseSupported(): boolean {
  return hid() !== null
}

/** What the manager needs from the editor. */
export interface SpaceMouseHost {
  store: EditorStore
  view: IRenderView
  /** run a command by id, the way the palette does (commands.ts runCommand: a disabled command does nothing) */
  runCommand(id: string): void
}

/** The running manager, set by startSpaceMouse. connectThreeDMouse and the test hook reach it here. */
let manager: Manager | null = null

class Manager {
  private readonly devices = new Set<HidDevice>()
  /** each source's last state: a device, a gamepad's key, or the test hook's stand-in */
  private readonly states = new Map<unknown, SpaceMouseState>()
  private readonly buttons = new ButtonTracker()
  private readonly offs: (() => void)[] = []
  /** 3D mice seen through the Gamepad API and not covered by an open WebHID device, by key */
  private readonly pads = new Map<string, PadFrame>()
  private readonly gamepads: GamepadSource
  /** getDevices() has answered, so a missing WebHID device means no permission, not "not listed yet" */
  private hidListed = false
  /** the full-access notice was offered in this load */
  private offered = false
  /** when the device last read off zero: the vendor driver's wheel events in that window are swallowed */
  private readonly wheel = new WheelMotion()

  constructor(private readonly host: SpaceMouseHost) {
    const api = hid()
    this.offs.push(installWheelGuard(this.wheel))
    // the app loses the focus: stop now rather than when the view's 250 ms stale-report timeout runs out
    const pause = (): void => {
      this.host.view.setSpaceMouseMotion(null)
      this.buttons.clear()
    }
    this.gamepads = new GamepadSource({ frame: (f) => this.feedPad(f), gone: (key) => this.dropPad(key), driver: () => this.noteDriver() })
    this.offs.push(() => this.gamepads.dispose())
    window.addEventListener('blur', pause)
    document.addEventListener('visibilitychange', pause)
    this.offs.push(
      () => window.removeEventListener('blur', pause),
      () => document.removeEventListener('visibilitychange', pause),
    )
    if (!api) return
    const onConnect = (e: Event): void => {
      const d = (e as HidConnectionEvent).device
      if (isThreeDMouse(d.vendorId, d.productId)) void this.adopt(d)
    }
    const onDisconnect = (e: Event): void => this.drop((e as HidConnectionEvent).device)
    api.addEventListener('connect', onConnect)
    api.addEventListener('disconnect', onDisconnect)
    this.offs.push(
      () => api.removeEventListener('connect', onConnect),
      () => api.removeEventListener('disconnect', onDisconnect),
    )
    // devices this site was allowed before open without asking again
    api
      .getDevices()
      .then((list) => {
        for (const d of list) if (isThreeDMouse(d.vendorId, d.productId)) void this.adopt(d)
      })
      .catch((e: unknown) => console.warn('[oip] listing 3D mice failed', e))
      .finally(() => {
        this.hidListed = true
        // a driver pad listed before getDevices() answered waited for this
        if (driverSeen && !this.offered) this.offerFullAccess()
      })
  }

  private readonly onReport = (e: Event): void => {
    const r = e as HidInputReportEvent
    this.feed(r.device, r.reportId, new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength))
  }

  async adopt(d: HidDevice): Promise<void> {
    if (this.devices.has(d)) return
    this.devices.add(d)
    d.addEventListener('inputreport', this.onReport)
    try {
      if (!d.opened) await d.open()
      // the gamepad twin of this device stops feeding (feedPad) and its held state goes
      for (const [key, pad] of this.pads) if (this.covered(pad)) this.dropPad(key)
      if (this.host.store.getState().spaceMouseNotice) this.host.store.dismissSpaceMouseNotice()
      this.updateStatus()
    } catch (e) {
      console.warn('[oip] opening the 3D mouse failed', e)
      this.drop(d)
    }
  }

  drop(d: HidDevice): void {
    if (!this.devices.delete(d)) return
    this.states.delete(d)
    d.removeEventListener('inputreport', this.onReport)
    this.host.view.setSpaceMouseMotion(null)
    this.buttons.clear()
    this.updateStatus()
  }

  private updateStatus(): void {
    const d = [...this.devices][0]
    const pad = [...this.pads.values()][0]
    if (d) setStatus({ kind: 'connected', via: 'hid', name: d.productName })
    else if (pad) setStatus({ kind: 'connected', via: 'gamepad', name: pad.name, buttons: pad.buttonCount })
    else if (driverSeen) setStatus({ kind: 'driver' })
    else setStatus(idleStatus())
  }

  /** The vendor driver's virtual pad is listed: a 3D mouse is there, readable only once WebHID access is allowed. */
  private noteDriver(): void {
    if (driverSeen) return
    driverSeen = true
    this.updateStatus()
    if (!this.offered) this.offerFullAccess()
  }

  /** A WebHID device for the same vendor and product is adopted, so it reads this one already. */
  private covered(pad: Pick<PadFrame, 'vendorId' | 'productId'>): boolean {
    for (const d of this.devices) if (d.vendorId === pad.vendorId && d.productId === pad.productId) return true
    return false
  }

  /** One poll of a 3D mouse gamepad, through the same path as a report. */
  feedPad(f: PadFrame): void {
    if (this.covered(f)) return
    const known = this.pads.has(f.key)
    this.pads.set(f.key, f)
    if (!known) this.updateStatus()
    // asked on every frame until it is decided, since getDevices() may answer after the pad first shows
    if (!this.offered) this.offerFullAccess()
    const prev = this.states.get(f.key) ?? INITIAL_SPACE_MOUSE_STATE
    const axesMoved = f.raw.some((v, i) => v !== prev.axes[i])
    const heldMoved = f.held.length !== prev.held.length || f.held.some((c, i) => c !== prev.held[i])
    // a cap held still reads the same axes every frame: the view still has to hear it, or its stale timeout stops it
    const deflected = f.raw.some((v) => v !== 0)
    const next: SpaceMouseState = {
      axes: axesMoved || deflected ? f.raw : prev.axes,
      held: heldMoved ? f.held : prev.held,
      sawCodeReport: false,
    }
    this.apply(f.key, prev, next)
  }

  dropPad(key: string): void {
    if (!this.pads.delete(key)) return
    this.states.delete(key)
    this.host.view.setSpaceMouseMotion(null)
    this.buttons.clear()
    this.updateStatus()
  }

  /**
   * The first 3D mouse the Gamepad API finds (or its driver's pad), with WebHID there but not granted: offer full
   * access once. A dismissal is remembered, so it never asks again in this browser.
   */
  private offerFullAccess(): void {
    if (!this.hidListed || this.devices.size > 0) return
    this.offered = true
    if (!hid() || fullAccessAsked()) return
    // with only the driver's pad nothing moves the view yet, so the notice says why access is needed
    const message = this.pads.size === 0 && driverSeen ? t(M.noticeDriverMessage) : t(M.noticeMessage)
    this.host.store.showSpaceMouseNotice(t(M.noticeTitle), message, {
      label: t(M.noticeAllow),
      command: 'spaceMouse.connect',
    })
  }

  /** One input report from a device (a real one, or the test hook's stand-in key). */
  feed(device: unknown, reportId: number, bytes: ArrayLike<number>): void {
    const prev = this.states.get(device) ?? INITIAL_SPACE_MOUSE_STATE
    this.apply(device, prev, parseReport(reportId, bytes, prev))
  }

  /** A source's new state: motion to the view when its axes changed, button edges to their actions. */
  private apply(device: unknown, prev: SpaceMouseState, next: SpaceMouseState): void {
    this.states.set(device, next)
    const allowed = motionAllowed({ hidden: document.hidden, focused: document.hasFocus() })
    if (next.axes !== prev.axes) {
      // counted even when motion is not allowed: the driver sends its wheel events all the same
      this.wheel.motion(next.axes, performance.now())
      this.host.view.setSpaceMouseMotion(allowed ? toMotion(next.axes, spaceMouseSettings()) : null)
    }
    if (next.held === prev.held) return
    const { pressed, released } = buttonEdges(prev.held, next.held)
    const now = performance.now()
    const settings = spaceMouseSettings()
    for (const code of pressed) {
      const action = this.buttons.press(code, settings.buttons[buttonName(code)], now)
      if (action && allowed) this.act(action)
    }
    for (const code of released) {
      const action = this.buttons.release(code, now)
      if (action && allowed) this.act(action)
    }
  }

  private act(a: ButtonAction): void {
    if (a.kind === 'run') this.host.runCommand(a.commandId)
    else if (a.kind === 'saveView') saveViewSlot(this.host.store, this.host.view, a.slot)
    else restoreViewSlot(this.host.store, this.host.view, a.slot)
  }

  dispose(): void {
    for (const off of this.offs) off()
    for (const d of this.devices) {
      d.removeEventListener('inputreport', this.onReport)
      if (d.opened) void d.close().catch(() => undefined)
    }
    this.devices.clear()
    this.pads.clear()
    this.states.clear()
    this.host.view.setSpaceMouseMotion(null)
    setStatus(idleStatus())
  }
}

/** Start listening for 3D mice. Call once the view and controller exist; the return stops it. */
export function startSpaceMouse(host: SpaceMouseHost): () => void {
  initSpaceMousePrefs()
  manager?.dispose()
  const m = new Manager(host)
  manager = m
  return () => {
    m.dispose()
    if (manager === m) manager = null
  }
}

/**
 * Ask the browser for a 3D mouse (its device chooser). Must run inside a user gesture (a click, a key press), or the
 * browser refuses. Resolves once the chooser closes.
 */
export async function connectThreeDMouse(): Promise<void> {
  const api = hid()
  if (!api) return
  try {
    const picked = await api.requestDevice({ filters: THREE_D_MOUSE_FILTERS })
    for (const d of picked) if (isThreeDMouse(d.vendorId, d.productId)) await manager?.adopt(d)
  } catch (e) {
    console.warn('[oip] connecting a 3D mouse failed', e)
  }
}

/** The full-access notice's ✕ or its Allow: close it, and never offer it again in this browser. */
export function dismissSpaceMouseNotice(store: Pick<EditorStore, 'dismissSpaceMouseNotice'>): void {
  rememberFullAccessAsked()
  store.dismissSpaceMouseNotice()
}

/** Flip the rotation lock (the device's lock button). */
export function toggleRotationLock(): void {
  setSpaceMousePref({ lockRotation: !spaceMouseSettings().lockRotation })
}

/** A stand-in device for the test hook: reports fed with it go through the same path as a real one's. */
const HOOK_DEVICE = {}

/** @internal test hook: drive the whole path without a device */
export function feedSpaceMouseReport(reportId: number, bytes: ArrayLike<number>): void {
  manager?.feed(HOOK_DEVICE, reportId, bytes)
}

let revealSection = false
const revealListeners = new Set<() => void>()

/** Settings' 3D mouse section scrolls into view when asked (the device's menu button), as Live link's does. */
export function requestSpaceMouseReveal(): void {
  revealSection = true
  for (const l of revealListeners) l()
}
export function onSpaceMouseReveal(l: () => void): () => void {
  revealListeners.add(l)
  return () => revealListeners.delete(l)
}
export function takeSpaceMouseReveal(): boolean {
  const r = revealSection
  revealSection = false
  return r
}
