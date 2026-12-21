// 3D mouse manager: adopts devices from the native desktop Raw Input bridge, WebHID or the
// Gamepad API and feeds calibrated motion to IRenderView and button actions to commands.ts.

import {
  buttonEdges,
  buttonName,
  hasMultiAxisCollection,
  INITIAL_MOUSE3D_STATE,
  isThreeDMouse,
  modelName,
  parseReport,
  THREE_D_MOUSE_FILTERS,
  toMotion,
  type Mouse3dDiagnostics,
  type Mouse3dState,
  type Mouse3dTransport,
} from '../../core/mouse3d'
import { defineMessages, t } from '../../core/i18n'
import type { IRenderView } from '../../render/api'
import type { NativeMouse3dDevice, NativeMouse3dEvent } from '../../render/wgpu/native'
import type { EditorStore } from '../store/store'
import { ButtonTracker, motionAllowed, type ButtonAction } from './buttons'
import { GamepadSource, gamepadsSupported, type PadFrame } from './gamepad'
import { fullAccessAsked, initMouse3dPrefs, mouse3dSettings, rememberFullAccessAsked, setMouse3dPref } from './prefs'
import { restoreViewSlot, saveViewSlot } from './savedViews'
import { installWheelGuard, WheelMotion } from './wheelGuard'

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

function isThreeDMouseDevice(d: HidDevice): boolean {
  if (!isThreeDMouse(d.vendorId, d.productId)) return false
  return d.collections === undefined || hasMultiAxisCollection(d.collections)
}

function hid(): Hid | null {
  return typeof navigator !== 'undefined' && 'hid' in navigator ? ((navigator as { hid?: Hid }).hid ?? null) : null
}

function nativeHid() {
  return typeof window !== 'undefined' ? (window.__oipNative?.mouse3d ?? null) : null
}

const M = defineMessages('mouse3d', {
  noticeTitle: '3D mouse found',
  noticeMessage: 'It moves the view now. Allow full access for all its buttons?',
  noticeAllow: 'Allow',
  unnamed: '3D mouse',
})

export type Mouse3dStatus =
  | { kind: 'unsupported' }
  | { kind: 'none' }
  | { kind: 'connected'; via: 'native' | 'hid'; name: string }
  | { kind: 'connected'; via: 'gamepad'; name: string; buttons: number }

function idleStatus(): Mouse3dStatus {
  return nativeHid() || hid() || gamepadsSupported() ? { kind: 'none' } : { kind: 'unsupported' }
}

let status: Mouse3dStatus = idleStatus()
const statusListeners = new Set<() => void>()

function setStatus(next: Mouse3dStatus): void {
  status = next
  for (const l of statusListeners) l()
}

export function mouse3dStatus(): Mouse3dStatus {
  return status
}
export function subscribeMouse3dStatus(fn: () => void): () => void {
  statusListeners.add(fn)
  return () => statusListeners.delete(fn)
}

/** True when the browser can open a WebHID device chooser (not needed when native HID is active). */
export function mouse3dSupported(): boolean {
  return nativeHid() === null && hid() !== null
}

/** True when the desktop shell provides direct OS Raw Input 3D mouse capture. */
export function mouse3dNative(): boolean {
  return nativeHid() !== null
}

export interface Mouse3dHost {
  store: EditorStore
  view: IRenderView
  runCommand(id: string): void
}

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

let manager: Manager | null = null

class Manager {
  private readonly nativeDevices = new Map<number, NativeMouse3dDevice>()
  private readonly devices = new Set<HidDevice>()
  private readonly states = new Map<unknown, Mouse3dState>()
  private readonly buttons = new ButtonTracker()
  private readonly offs: (() => void)[] = []
  private readonly pads = new Map<string, PadFrame>()
  private readonly gamepads?: GamepadSource
  private readonly wheel = new WheelMotion()
  private hidListed = false
  private offered = false

  constructor(private readonly host: Mouse3dHost) {
    const pause = (): void => {
      this.host.view.setMouse3dMotion(null)
      this.buttons.clear()
    }
    this.offs.push(installWheelGuard(this.wheel))
    window.addEventListener('blur', pause)
    document.addEventListener('visibilitychange', pause)
    this.offs.push(
      () => window.removeEventListener('blur', pause),
      () => document.removeEventListener('visibilitychange', pause),
    )

    // On desktop with native Raw Input, skip WebHID and Gamepad API to avoid duplicate input or missing OSR choosers.
    const native = nativeHid()
    if (native) {
      for (const dev of native.devices()) this.adoptNative(dev)
      const unsub = native.subscribe((event) => this.onNativeEvent(event))
      this.offs.push(unsub)
      this.updateStatus()
      return
    }

    this.gamepads = new GamepadSource({ frame: (f) => this.feedPad(f), gone: (key) => this.dropPad(key) })
    this.offs.push(() => this.gamepads?.dispose())

    const api = hid()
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

  private adoptNative(dev: NativeMouse3dDevice): void {
    if (!isThreeDMouse(dev.vendorId, dev.productId)) return
    this.nativeDevices.set(dev.id, dev)
    if (this.host.store.getState().mouse3dNotice) this.host.store.dismissMouse3dNotice()
    this.updateStatus()
  }

  private dropNative(id: number): void {
    const dev = this.nativeDevices.get(id)
    if (!dev) return
    this.nativeDevices.delete(id)
    this.states.delete(dev)
    this.dropDiag(dev)
    this.host.view.setMouse3dMotion(null)
    this.buttons.clear()
    this.updateStatus()
  }

  private onNativeEvent(event: NativeMouse3dEvent): void {
    if (event.kind === 'connect') {
      this.adoptNative(event)
      return
    }
    if (event.kind === 'disconnect') {
      this.dropNative(event.id)
      return
    }
    const dev = this.nativeDevices.get(event.id)
    if (dev) this.feed(dev, event.reportId, event.data)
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
    const native = [...this.nativeDevices.values()][0]
    const d = [...this.devices][0]
    const pad = [...this.pads.values()][0]
    if (native) setStatus({ kind: 'connected', via: 'native', name: modelName(native.vendorId, native.productId) ?? native.name })
    else if (d) setStatus({ kind: 'connected', via: 'hid', name: modelName(d.vendorId, d.productId) ?? d.productName })
    else if (pad) setStatus({ kind: 'connected', via: 'gamepad', name: pad.name, buttons: pad.buttonCount })
    else setStatus(idleStatus())
  }

  private covered(pad: Pick<PadFrame, 'vendorId' | 'productId'>): boolean {
    for (const d of this.devices) if (d.vendorId === pad.vendorId && d.productId === pad.productId) return true
    return false
  }

  feedPad(f: PadFrame): void {
    if (this.covered(f)) return
    const known = this.pads.has(f.key)
    this.pads.set(f.key, f)
    if (!known) this.updateStatus()
    if (!this.offered) this.offerFullAccess()
    const prev = this.states.get(f.key) ?? INITIAL_MOUSE3D_STATE
    const axesMoved = f.raw.some((v, i) => v !== prev.axes[i])
    const heldMoved = f.held.length !== prev.held.length || f.held.some((c, i) => c !== prev.held[i])
    // A deflected cap held still repeats the same axes every frame; keep refreshing the view so it does not time out.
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

  private offerFullAccess(): void {
    if (!this.hidListed || this.devices.size > 0) return
    this.offered = true
    if (!hid() || fullAccessAsked()) return
    this.host.store.showMouse3dNotice(t(M.noticeTitle), t(M.noticeMessage), {
      label: t(M.noticeAllow),
      command: 'mouse3d.connect',
    })
  }

  feed(device: unknown, reportId: number, bytes: ArrayLike<number>): void {
    const prev = this.states.get(device) ?? INITIAL_MOUSE3D_STATE
    this.apply(device, prev, parseReport(reportId, bytes, prev), reportId)
  }

  private diagInfo(src: unknown): Pick<Mouse3dDiagnostics, 'name' | 'vendorId' | 'productId' | 'via'> | null {
    const pad = typeof src === 'string' ? this.pads.get(src) : undefined
    if (pad) return { name: pad.name, vendorId: pad.vendorId, productId: pad.productId, via: 'gamepad' }
    for (const dev of this.nativeDevices.values()) {
      if (dev === src) return { name: dev.name, vendorId: dev.vendorId, productId: dev.productId, via: 'native' }
    }
    const d = src as Partial<HidDevice> & { via?: Mouse3dTransport }
    if (typeof d.vendorId !== 'number' || typeof d.productId !== 'number') return null
    return { name: d.productName ?? '', vendorId: d.vendorId, productId: d.productId, via: d.via ?? 'hid' }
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

  private dropDiag(src: unknown): void {
    if (diagSource !== src) return
    diagReset()
    diagNotify()
  }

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
    this.nativeDevices.clear()
    this.devices.clear()
    this.pads.clear()
    this.states.clear()
    diagReset()
    diagNotify()
    this.host.view.setMouse3dMotion(null)
    setStatus(idleStatus())
  }
}

/** Start listening for 3D mice. Returns a cleanup callback. */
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

/** Open the browser WebHID device chooser inside a user gesture. */
export async function connectThreeDMouse(): Promise<void> {
  if (nativeHid()) return
  const api = hid()
  if (!api) return
  try {
    const picked = await api.requestDevice({ filters: THREE_D_MOUSE_FILTERS })
    for (const d of picked) if (isThreeDMouseDevice(d)) await manager?.adopt(d)
  } catch (e) {
    console.warn('[oip] connecting a 3D mouse failed', e)
  }
}

/** Dismiss the full-access notice and remember that choice in this browser. */
export function dismissMouse3dNotice(store: Pick<EditorStore, 'dismissMouse3dNotice'>): void {
  rememberFullAccessAsked()
  store.dismissMouse3dNotice()
}

/** Toggle rotation lock from the device button or command palette. */
export function toggleRotationLock(): void {
  setMouse3dPref({ lockRotation: !mouse3dSettings().lockRotation })
}

const HOOK_DEVICE = { vendorId: 0x256f, productId: 0xc633, productName: '' }

/** @internal test hook: feed a raw HID report without hardware */
export function feedMouse3dReport(reportId: number, bytes: ArrayLike<number>): void {
  manager?.feed(HOOK_DEVICE, reportId, bytes)
}

let revealSection = false
const revealListeners = new Set<() => void>()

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
