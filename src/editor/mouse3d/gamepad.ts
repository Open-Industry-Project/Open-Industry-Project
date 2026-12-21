// Gamepad API fallback for 3D mice in browsers without granted WebHID permission. Polls
// navigator.getGamepads() on animation frames only while a matching 3D mouse is connected.

import { gamepadButtonsToCodes, gamepadToRaw, isThreeDMouseGamepad, parseGamepadId } from '../../core/mouse3d'

export interface PadFrame {
  key: string
  vendorId: number
  productId: number
  name: string
  buttonCount: number
  raw: [number, number, number, number, number, number]
  held: number[]
}

export interface PadSink {
  frame(f: PadFrame): void
  gone(key: string): void
}

/** Extract the product name from a Chrome or Firefox gamepad id string. */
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
  private readonly pads = new Set<number>()
  private raf = 0
  private readonly offs: (() => void)[] = []

  constructor(private readonly sink: PadSink) {
    if (!gamepadsSupported()) return
    const onConnect = (e: Event): void => {
      const pad = (e as GamepadEvent).gamepad
      if (isThreeDMouseGamepad(pad.id)) this.track(pad.index)
    }
    const onDisconnect = (e: Event): void => this.untrack((e as GamepadEvent).gamepad.index)
    window.addEventListener('gamepadconnected', onConnect)
    window.addEventListener('gamepaddisconnected', onDisconnect)
    this.offs.push(
      () => window.removeEventListener('gamepadconnected', onConnect),
      () => window.removeEventListener('gamepaddisconnected', onDisconnect),
    )
    for (const pad of navigator.getGamepads()) if (pad && isThreeDMouseGamepad(pad.id)) this.track(pad.index)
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
