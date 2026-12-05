// The 3D mouse through the Gamepad API: no permission, but only report 3's 31 buttons (core/spaceMouse.ts, "The
// Gamepad API path"). Chrome lists the device once the cap first moves. The pads are polled once per animation frame,
// and only while a 3D mouse is listed: with none there is no frame loop. What a frame read goes to the same
// manager as a WebHID report (device.ts). The vendor driver's virtual pad is never polled: the sink only hears that it
// is there.

import { gamepadButtonsToCodes, gamepadToRaw, isThreeDMouseDriverGamepad, isThreeDMouseGamepad, parseGamepadId } from '../../core/spaceMouse'

/** One poll of one 3D mouse gamepad. */
export interface PadFrame {
  /** stable while the pad stays listed: its slot in navigator.getGamepads() */
  key: string
  vendorId: number
  productId: number
  /** the product name from the gamepad id, '' when it has none */
  name: string
  /** how many buttons the API lists for it */
  buttonCount: number
  /** x y z rx ry rz on the int16 scale of the HID report */
  raw: [number, number, number, number, number, number]
  /** held button codes, ascending */
  held: number[]
}

export interface PadSink {
  frame(f: PadFrame): void
  gone(key: string): void
  /** the vendor driver's virtual pad is listed: a 3D mouse is there, hidden from this API by its driver */
  driver(): void
}

/** The product name in a gamepad id: Chrome's "Name (Vendor: ...)" or Firefox's "vvvv-pppp-Name". */
export function gamepadName(id: string): string {
  const chrome = /^(.*?)\s*\(Vendor:/i.exec(id)
  if (chrome) return chrome[1]!.trim()
  const firefox = /^[0-9a-f]{1,4}-[0-9a-f]{1,4}-(.*)$/i.exec(id)
  return firefox ? firefox[1]!.trim() : ''
}

export function gamepadsSupported(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.getGamepads === 'function'
}

export class GamepadSource {
  /** listed 3D mice, by slot index */
  private readonly pads = new Set<number>()
  private raf = 0
  private readonly offs: (() => void)[] = []

  constructor(private readonly sink: PadSink) {
    if (!gamepadsSupported()) return
    const onConnect = (e: Event): void => {
      const pad = (e as GamepadEvent).gamepad
      if (isThreeDMouseGamepad(pad.id)) this.track(pad.index)
      else if (isThreeDMouseDriverGamepad(pad.id)) this.sink.driver()
    }
    const onDisconnect = (e: Event): void => this.untrack((e as GamepadEvent).gamepad.index)
    window.addEventListener('gamepadconnected', onConnect)
    window.addEventListener('gamepaddisconnected', onDisconnect)
    this.offs.push(
      () => window.removeEventListener('gamepadconnected', onConnect),
      () => window.removeEventListener('gamepaddisconnected', onDisconnect),
    )
    // a pad listed before this source started (a reload after the cap moved) fires no connect event
    for (const pad of navigator.getGamepads()) {
      if (pad && isThreeDMouseGamepad(pad.id)) this.track(pad.index)
      else if (pad && isThreeDMouseDriverGamepad(pad.id)) this.sink.driver()
    }
  }

  private track(index: number): void {
    this.pads.add(index)
    if (this.raf === 0) this.raf = requestAnimationFrame(this.poll)
  }

  private untrack(index: number): void {
    if (this.pads.delete(index)) this.sink.gone(`gamepad:${index}`)
  }

  private readonly poll = (): void => {
    this.raf = 0
    // the API hands out snapshots, so the list is read again on every frame
    const list = navigator.getGamepads()
    for (const index of [...this.pads]) {
      const pad = list[index]
      if (!pad || !pad.connected || !isThreeDMouseGamepad(pad.id)) {
        this.untrack(index)
        continue
      }
      const ids = parseGamepadId(pad.id)!
      this.sink.frame({
        key: `gamepad:${index}`,
        vendorId: ids.vendorId,
        productId: ids.productId,
        name: gamepadName(pad.id),
        buttonCount: pad.buttons.length,
        raw: gamepadToRaw(pad.axes),
        held: gamepadButtonsToCodes(pad.buttons.map((b) => b.pressed)),
      })
    }
    if (this.pads.size > 0) this.raf = requestAnimationFrame(this.poll)
  }

  dispose(): void {
    for (const off of this.offs) off()
    if (this.raf !== 0) cancelAnimationFrame(this.raf)
    this.raf = 0
    this.pads.clear()
  }
}
