// Watches for a 3D mouse and dynamically loads device.ts only when one appears or Connect is
// clicked, keeping the first-frame JS bundle small for users without a 3D mouse.
import type { EditorStore } from '../store/store'
import type { Mouse3dHost } from './device'

type DeviceModule = typeof import('./device')

// Duplicated from core/mouse3d.ts so watching does not pull the parser chunk into the first frame.
// mouse3d.test.ts verifies these match core/mouse3d.ts.
export function isThreeDMouse(vendorId: number, productId: number): boolean {
  return vendorId === 0x256f || (vendorId === 0x046d && productId >= 0xc600 && productId <= 0xc6ff)
}

function padIds(id: string): [number, number] | null {
  const m =
    /Vendor:\s*([0-9a-f]{1,4})\s+Product:\s*([0-9a-f]{1,4})/i.exec(id) ?? /^([0-9a-f]{1,4})-([0-9a-f]{1,4})-/i.exec(id)
  return m ? [parseInt(m[1]!, 16), parseInt(m[2]!, 16)] : null
}

export function isThreeDMouseGamepad(id: string): boolean {
  const ids = padIds(id)
  return ids !== null && isThreeDMouse(ids[0], ids[1])
}

interface HidIds {
  readonly vendorId: number
  readonly productId: number
  readonly collections?: readonly { readonly usagePage?: number; readonly usage?: number }[]
}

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

/** Load and start the 3D mouse manager once for the active editor session. */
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

/** Watch for a 3D mouse via native Raw Input (desktop) or WebHID / Gamepad API (browser). */
export function startMouse3d(h: Mouse3dHost): () => void {
  host = h
  const offs: (() => void)[] = []
  let active = true
  const unwatch = (): void => {
    active = false
    for (const off of offs.splice(0)) off()
  }
  const found = (): void => {
    if (!active || host !== h) return
    unwatch()
    void runMouse3d()
  }

  const native = typeof window !== 'undefined' ? window.__oipNative?.mouse3d : undefined
  if (native) {
    const off = native.subscribe((event) => {
      if (event.kind === 'connect' && isThreeDMouse(event.vendorId, event.productId)) found()
    })
    if (active) offs.push(off)
    if (native.devices().some((d) => isThreeDMouse(d.vendorId, d.productId))) found()
  } else {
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
      if (navigator.getGamepads().some((p) => p && isThreeDMouseGamepad(p.id))) found()
    }
  }

  if (import.meta.env.DEV || new URLSearchParams(location.search).has('hook')) {
    const hook = (window.__oip ??= {})
    hook.mouse3d = {
      feedReport: (reportId, bytes) => runMouse3d().then((m) => m?.feedMouse3dReport(reportId, bytes), () => undefined),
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

export function dismissMouse3dNotice(store: Pick<EditorStore, 'dismissMouse3dNotice'>): void {
  loaded?.dismissMouse3dNotice(store)
}
