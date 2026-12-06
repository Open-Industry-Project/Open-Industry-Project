// The 3D mouse: finds the device, reads it and hands its motion and buttons on. Motion goes to the view
// (IRenderView.setMouse3dMotion), buttons run the commands Settings assigns them (commands.ts). Parsing and
// calibration are core/mouse3d.ts; this module only owns the browser's device and the app's wiring.
//
// Two paths feed the same pipeline. WebHID (Chromium: Chrome, Edge, the desktop app) reads every button but needs a
// one-time permission. The Gamepad API (gamepad.ts) needs none but lists only 31 buttons. A gamepad whose vendor and
// product match an open WebHID device is ignored, so the device never moves the view twice. With neither API the
// status reads 'unsupported' and nothing runs.

import {
  buttonEdges,
  buttonName,
  INITIAL_MOUSE3D_STATE,
  hasMultiAxisCollection,
  isThreeDMouse,
  modelName,
  parseReport,
  THREE_D_MOUSE_FILTERS,
  toMotion,
  type Mouse3dDiagnostics,
  type Mouse3dState,
} from '../../core/mouse3d'
import { defineMessages, t } from '../../core/i18n'
import type { IRenderView } from '../../render/api'
import type { EditorStore } from '../store/store'
import { ButtonTracker, motionAllowed, type ButtonAction } from './buttons'
import { GamepadSource, gamepadsSupported, type PadFrame } from './gamepad'
import { fullAccessAsked, initMouse3dPrefs, rememberFullAccessAsked, setMouse3dPref, mouse3dSettings } from './prefs'
import { restoreViewSlot, saveViewSlot } from './savedViews'
import { WheelMotion, installWheelGuard } from './wheelGuard'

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
  /** top-level collections; older browsers leave it out */
  readonly collections?: readonly { readonly usagePage?: number; readonly usage?: number }[]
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

/**
 * A 3D mouse by its ids, and by its multi-axis controller collection when the browser lists collections, so the same
 * vendor's receivers and keyboards are not taken for one.
 */
function isThreeDMouseDevice(d: HidDevice): boolean {
  if (!isThreeDMouse(d.vendorId, d.productId)) return false
  return d.collections === undefined || hasMultiAxisCollection(d.collections)
}

function hid(): Hid | null {
  return typeof navigator !== 'undefined' && 'hid' in navigator ? ((navigator as { hid?: Hid }).hid ?? null) : null
}

const M = defineMessages('mouse3d', {
  noticeTitle: '3D mouse found',
  noticeMessage: 'It moves the view now. Allow full access for all its buttons?',
  noticeAllow: 'Allow',
  unnamed: '3D mouse',
})

/**
 * `name` is the device's product name, '' when it gives none. `via`: 'hid' reads every button (full), 'gamepad'
 * only the `buttons` the Gamepad API lists (basic).
 */
export type Mouse3dStatus =
  | { kind: 'unsupported' }
  | { kind: 'none' }
  | { kind: 'connected'; via: 'hid'; name: string }
  | { kind: 'connected'; via: 'gamepad'; name: string; buttons: number }

function idleStatus(): Mouse3dStatus {
  return hid() || gamepadsSupported() ? { kind: 'none' } : { kind: 'unsupported' }
}

let status: Mouse3dStatus = idleStatus()
const statusListeners = new Set<() => void>()

function setStatus(next: Mouse3dStatus): void {
  status = next
  for (const l of statusListeners) l()
}

/** useSyncExternalStore pair: the status object is replaced on each change. */
export function mouse3dStatus(): Mouse3dStatus {
  return status
}
export function subscribeMouse3dStatus(fn: () => void): () => void {
  statusListeners.add(fn)
  return () => statusListeners.delete(fn)
}

/** WebHID is there, so connectThreeDMouse can ask for full access. */
export function mouse3dSupported(): boolean {
  return hid() !== null
}

/** What the manager needs from the editor. */
export interface Mouse3dHost {
  store: EditorStore
  view: IRenderView
  /** run a command by id, the way the palette does (commands.ts runCommand: a disabled command does nothing) */
  runCommand(id: string): void
}

// Diagnostics (Settings > Input devices): the last state of the source that reported last, kept only while something
// listens, so a closed section costs nothing. The snapshot is replaced at most once per animation frame.
const diagListeners = new Set<() => void>()
let diagSnap: Mouse3dDiagnostics | null = null
let diagSource: unknown = null
let diagReportId: number | null = null
let diagSeen = new Set<number>()
let diagMin: number[] = []
let diagMax: number[] = []
let diagFrame = 0

function diagReset(): void {
  diagSnap = null
  diagSource = null
  diagReportId = null
  diagSeen = new Set()
  diagMin = []
  diagMax = []
  if (diagFrame !== 0) cancelAnimationFrame(diagFrame)
  diagFrame = 0
}

function diagNotify(): void {
  for (const l of diagListeners) l()
}

/** useSyncExternalStore pair for the Diagnostics section: subscribing starts the recording, the last unsubscribe ends it. */
export function subscribeMouse3dDiagnostics(fn: () => void): () => void {
  diagListeners.add(fn)
  return () => {
    diagListeners.delete(fn)
    if (diagListeners.size === 0) diagReset()
  }
}
export function mouse3dDiagnostics(): Mouse3dDiagnostics | null {
  return diagSnap
}

/** The running manager, set by startMouse3d. connectThreeDMouse and the test hook reach it here. */
let manager: Manager | null = null

class Manager {
  private readonly devices = new Set<HidDevice>()
  /** each source's last state: a device, a gamepad's key, or the test hook's stand-in */
  private readonly states = new Map<unknown, Mouse3dState>()
  private readonly buttons = new ButtonTracker()
  private readonly offs: (() => void)[] = []
  /** 3D mice seen through the Gamepad API and not covered by an open WebHID device, by key */
  private readonly pads = new Map<string, PadFrame>()
  private readonly gamepads: GamepadSource
  /** when the device last moved the view, for the wheel guard (wheelGuard.ts) */
  private readonly wheel = new WheelMotion()
  /** getDevices() has answered, so a missing WebHID device means no permission, not "not listed yet" */
  private hidListed = false
  /** the full-access notice was offered in this load */
  private offered = false

  constructor(private readonly host: Mouse3dHost) {
    const api = hid()
    // the app loses the focus: stop now rather than when the view's 250 ms stale-report timeout runs out
    const pause = (): void => {
      this.host.view.setMouse3dMotion(null)
      this.buttons.clear()
    }
    this.gamepads = new GamepadSource({ frame: (f) => this.feedPad(f), gone: (key) => this.dropPad(key) })
    this.offs.push(() => this.gamepads.dispose(), installWheelGuard(this.wheel))
    window.addEventListener('blur', pause)
    document.addEventListener('visibilitychange', pause)
    this.offs.push(
      () => window.removeEventListener('blur', pause),
      () => document.removeEventListener('visibilitychange', pause),
    )
    if (!api) return
    const onConnect = (e: Event): void => {
      const d = (e as HidConnectionEvent).device
      if (isThreeDMouseDevice(d)) void this.adopt(d)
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
        for (const d of list) if (isThreeDMouseDevice(d)) void this.adopt(d)
      })
      .catch((e: unknown) => console.warn('[oip] listing 3D mice failed', e))
      .finally(() => {
        this.hidListed = true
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
      if (this.host.store.getState().mouse3dNotice) this.host.store.dismissMouse3dNotice()
      this.updateStatus()
    } catch (e) {
      console.warn('[oip] opening the 3D mouse failed', e)
      this.drop(d)
    }
  }

  drop(d: HidDevice): void {
    if (!this.devices.delete(d)) return
    this.states.delete(d)
    this.dropDiag(d)
    d.removeEventListener('inputreport', this.onReport)
    this.host.view.setMouse3dMotion(null)
    this.buttons.clear()
    this.updateStatus()
  }

  private updateStatus(): void {
    const d = [...this.devices][0]
    const pad = [...this.pads.values()][0]
    if (d) setStatus({ kind: 'connected', via: 'hid', name: d.productName })
    else if (pad) setStatus({ kind: 'connected', via: 'gamepad', name: pad.name, buttons: pad.buttonCount })
    else setStatus(idleStatus())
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
    const prev = this.states.get(f.key) ?? INITIAL_MOUSE3D_STATE
    const axesMoved = f.raw.some((v, i) => v !== prev.axes[i])
    const heldMoved = f.held.length !== prev.held.length || f.held.some((c, i) => c !== prev.held[i])
    // a cap held still reads the same axes every frame: the view still has to hear it, or its stale timeout stops it
    const deflected = f.raw.some((v) => v !== 0)
    const next: Mouse3dState = {
      axes: axesMoved || deflected ? f.raw : prev.axes,
      held: heldMoved ? f.held : prev.held,
      sawCodeReport: false,
    }
    this.apply(f.key, prev, next)
  }

  dropPad(key: string): void {
    if (!this.pads.delete(key)) return
    this.states.delete(key)
    this.dropDiag(key)
    this.host.view.setMouse3dMotion(null)
    this.buttons.clear()
    this.updateStatus()
  }

  /**
   * The first 3D mouse the Gamepad API finds, with WebHID there but not granted: offer full
   * access once. A dismissal is remembered, so it never asks again in this browser.
   */
  private offerFullAccess(): void {
    if (!this.hidListed || this.devices.size > 0) return
    this.offered = true
    if (!hid() || fullAccessAsked()) return
    this.host.store.showMouse3dNotice(t(M.noticeTitle), t(M.noticeMessage), {
      label: t(M.noticeAllow),
      command: 'mouse3d.connect',
    })
  }

  /** One input report from a device (a real one, or the test hook's stand-in key). */
  feed(device: unknown, reportId: number, bytes: ArrayLike<number>): void {
    const prev = this.states.get(device) ?? INITIAL_MOUSE3D_STATE
    this.apply(device, prev, parseReport(reportId, bytes, prev), reportId)
  }

  /** What the Diagnostics section shows of a source: its ids and path, or null for one this manager does not know. */
  private diagInfo(src: unknown): Pick<Mouse3dDiagnostics, 'name' | 'vendorId' | 'productId' | 'via'> | null {
    const pad = typeof src === 'string' ? this.pads.get(src) : undefined
    if (pad) return { name: pad.name, vendorId: pad.vendorId, productId: pad.productId, via: 'gamepad' }
    const d = src as Partial<HidDevice>
    if (typeof d.vendorId !== 'number' || typeof d.productId !== 'number') return null
    return { name: d.productName ?? '', vendorId: d.vendorId, productId: d.productId, via: 'hid' }
  }

  private noteDiag(src: unknown, state: Mouse3dState, reportId: number | undefined): void {
    if (diagSource !== src) {
      diagSource = src
      diagReportId = null
      diagSeen = new Set()
      diagMin = []
      diagMax = []
    }
    if (reportId !== undefined) diagReportId = reportId
    state.axes.forEach((v, i) => {
      diagMin[i] = Math.min(diagMin[i] ?? 0, v)
      diagMax[i] = Math.max(diagMax[i] ?? 0, v)
    })
    for (const c of state.held) diagSeen.add(c)
    if (diagFrame !== 0) return
    diagFrame = requestAnimationFrame(() => {
      diagFrame = 0
      const info = this.diagInfo(diagSource)
      const held = this.states.get(diagSource)
      if (!info || !held) return
      diagSnap = {
        ...info,
        name: modelName(info.vendorId, info.productId) ?? (info.name || t(M.unnamed)),
        axes: held.axes,
        held: held.held,
        reportId: diagReportId,
        seen: [...diagSeen].sort((a, b) => a - b),
        axisMin: diagMin,
        axisMax: diagMax,
      }
      diagNotify()
    })
  }

  /** A source went away: its diagnostics go with it. */
  private dropDiag(src: unknown): void {
    if (diagSource !== src) return
    diagReset()
    diagNotify()
  }

  /** A source's new state: motion to the view when its axes changed, button edges to their actions. */
  private apply(device: unknown, prev: Mouse3dState, next: Mouse3dState, reportId?: number): void {
    this.states.set(device, next)
    if (diagListeners.size > 0) this.noteDiag(device, next, reportId)
    const allowed = motionAllowed({ hidden: document.hidden, focused: document.hasFocus() })
    if (next.axes !== prev.axes) {
      const motion = allowed ? toMotion(next.axes, mouse3dSettings()) : null
      this.wheel.motion(motion, performance.now())
      this.host.view.setMouse3dMotion(motion)
    }
    if (next.held === prev.held) return
    const { pressed, released } = buttonEdges(prev.held, next.held)
    const now = performance.now()
    const settings = mouse3dSettings()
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
    diagReset()
    diagNotify()
    this.host.view.setMouse3dMotion(null)
    setStatus(idleStatus())
  }
}

/** Start listening for 3D mice. Call once the view and controller exist; the return stops it. */
export function startMouse3d(host: Mouse3dHost): () => void {
  initMouse3dPrefs()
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
    for (const d of picked) if (isThreeDMouseDevice(d)) await manager?.adopt(d)
  } catch (e) {
    console.warn('[oip] connecting a 3D mouse failed', e)
  }
}

/** The full-access notice's ✕ or its Allow: close it, and never offer it again in this browser. */
export function dismissMouse3dNotice(store: Pick<EditorStore, 'dismissMouse3dNotice'>): void {
  rememberFullAccessAsked()
  store.dismissMouse3dNotice()
}

/** Flip the rotation lock (the device's lock button). */
export function toggleRotationLock(): void {
  setMouse3dPref({ lockRotation: !mouse3dSettings().lockRotation })
}

/** A stand-in device for the test hook: reports fed with it go through the same path as a real one's. */
const HOOK_DEVICE = { vendorId: 0x256f, productId: 0xc633, productName: '' }

/** @internal test hook: drive the whole path without a device */
export function feedMouse3dReport(reportId: number, bytes: ArrayLike<number>): void {
  manager?.feed(HOOK_DEVICE, reportId, bytes)
}

let revealSection = false
const revealListeners = new Set<() => void>()

/** Settings' 3D mouse section scrolls into view when asked (the device's menu button), as Live link's does. */
export function requestMouse3dReveal(): void {
  revealSection = true
  for (const l of revealListeners) l()
}
export function onMouse3dReveal(l: () => void): () => void {
  revealListeners.add(l)
  return () => revealListeners.delete(l)
}
export function takeMouse3dReveal(): boolean {
  const r = revealSection
  revealSection = false
  return r
}
