// Watches for a 3D mouse and loads the device code (device.ts) only once one shows up, or when the user asks to
// connect one. Most users have none, so a page with no 3D mouse never fetches that chunk.
//
// A 3D mouse shows up as a WebHID device this site was allowed before (getDevices, or a 'connect' event) or as a
// gamepad (listed by getGamepads, or a 'gamepadconnected' event). Nothing has to be handed over: the device code lists
// both again when it starts, so it sees the device the watcher saw.
import type { EditorStore } from '../store/store'
import type { Mouse3dHost } from './device'

type DeviceModule = typeof import('./device')

// The ids core/mouse3d.ts's isThreeDMouse, hasMultiAxisCollection and parseGamepadId match, copied here:
// importing that module would pull all of it into the first frame, since device.ts shares it (about 5 KB).
// mouse3d.test.ts keeps the two in step.
export function isThreeDMouse(vendorId: number, productId: number): boolean {
  return vendorId === 0x256f || (vendorId === 0x046d && productId >= 0xc600 && productId <= 0xc6ff)
}
/** Chrome's "Name (Vendor: 256f Product: c633)" or Firefox's "256f-c633-Name": [vendor, product], or null */
function padIds(id: string): [number, number] | null {
  const m = /Vendor:\s*([0-9a-f]{1,4})\s+Product:\s*([0-9a-f]{1,4})/i.exec(id) ?? /^([0-9a-f]{1,4})-([0-9a-f]{1,4})-/i.exec(id)
  return m ? [parseInt(m[1]!, 16), parseInt(m[2]!, 16)] : null
}
export function isThreeDMouseGamepad(id: string): boolean {
  const ids = padIds(id)
  return ids !== null && isThreeDMouse(ids[0], ids[1])
}

// The slice of WebHID the watcher reads. TypeScript's DOM lib has no WebHID types.
interface HidIds {
  readonly vendorId: number
  readonly productId: number
  readonly collections?: readonly { readonly usagePage?: number; readonly usage?: number }[]
}

/** A WebHID device that is a 3D mouse: its ids, and a multi-axis controller collection (page 1, usage 8) when listed. */
export function isThreeDMouseDevice(d: HidIds): boolean {
  if (!isThreeDMouse(d.vendorId, d.productId)) return false
  return d.collections === undefined || d.collections.some((c) => c.usagePage === 0x01 && c.usage === 0x08)
}
interface HidWatch extends EventTarget {
  getDevices(): Promise<HidIds[]>
}

function hid(): HidWatch | null {
  return typeof navigator !== 'undefined' && 'hid' in navigator ? ((navigator as { hid?: HidWatch }).hid ?? null) : null
}

let host: Mouse3dHost | null = null
let loading: Promise<DeviceModule> | null = null
let loaded: DeviceModule | null = null
let stopDevice: (() => void) | null = null

/** One fetch for every caller. A failed one is forgotten, so the next ask tries again. */
function load(): Promise<DeviceModule> {
  loading ??= import('./device').then(
    (m) => (loaded = m),
    (e: unknown) => {
      loading = null
      throw e
    },
  )
  return loading
}

/**
 * Load the device code and start it for the editor, once. Resolves to the module, or null when it failed to load.
 * Used when a 3D mouse shows up, by the Connect paths (a device the browser has not listed yet), and by the test hook.
 */
export function runMouse3d(): Promise<DeviceModule | null> {
  return load().then(
    (m) => {
      if (host && !stopDevice) stopDevice = m.startMouse3d(host)
      return m
    },
    (e: unknown) => {
      console.warn('[oip] loading the 3D mouse code failed', e)
      return null
    },
  )
}

/** Watch for a 3D mouse. Call once the view and controller exist; the return stops the watch and the device code. */
export function startMouse3d(h: Mouse3dHost): () => void {
  host = h
  const offs: (() => void)[] = []
  const unwatch = (): void => {
    for (const off of offs.splice(0)) off()
  }
  // the device code listens for itself from here on
  const found = (): void => {
    if (host !== h) return
    unwatch()
    void runMouse3d()
  }
  const api = hid()
  if (api) {
    const onConnect = (e: Event): void => {
      const d = (e as Event & { device: HidIds }).device
      if (isThreeDMouseDevice(d)) found()
    }
    api.addEventListener('connect', onConnect)
    offs.push(() => api.removeEventListener('connect', onConnect))
    api
      .getDevices()
      .then((list) => {
        if (list.some(isThreeDMouseDevice)) found()
      })
      .catch(() => undefined)
  }
  if (typeof navigator !== 'undefined' && typeof navigator.getGamepads === 'function') {
    const onPad = (e: Event): void => {
      if (isThreeDMouseGamepad((e as GamepadEvent).gamepad.id)) found()
    }
    window.addEventListener('gamepadconnected', onPad)
    offs.push(() => window.removeEventListener('gamepadconnected', onPad))
    // a pad listed before the watch started (a reload after the cap moved) fires no connect event
    if (navigator.getGamepads().some((p) => p && isThreeDMouseGamepad(p.id))) found()
  }
  // the gate hook loads the device code on its first report, so a page that feeds none still loads without it
  if (import.meta.env.DEV || new URLSearchParams(location.search).has('hook')) {
    const hook = (window.__oip ??= {})
    hook.mouse3d = {
      feedReport: (reportId, bytes) => runMouse3d().then((m) => m?.feedMouse3dReport(reportId, bytes)),
      loaded: () => stopDevice !== null,
    }
  }
  return () => {
    unwatch()
    if (host === h) host = null
    stopDevice?.()
    stopDevice = null
  }
}

/** The notice shows only after the device code is running, so loaded is set by then. */
export function dismissMouse3dNotice(store: Pick<EditorStore, 'dismissMouse3dNotice'>): void {
  loaded?.dismissMouse3dNotice(store)
}
