import { travelRuntime, type TravelRuntime } from '../core/signalModule'
import type { TravelAsk } from './embeddedBehavior'

export interface TravelBinding {
  offset: number
  encoderKey: string
  pulseKey: string
}

type Tags = Record<string, number | boolean | string>
type TravelSnapshot = TravelAsk & { odo: number; since: number; pulse: boolean }

/** One Rust counter per encoder. Only the binding and the names cross the SDK boundary. */
export class TravelArena {
  private runtime?: TravelRuntime

  private get wasm() { return this.runtime ??= travelRuntime() }

  allocate(): TravelBinding {
    return { offset: this.wasm.travel_create(0, 0, 0, 0, false), encoderKey: '', pulseKey: '' }
  }

  release({ offset }: TravelBinding): void {
    this.wasm.travel_release(offset)
  }

  snapshot({ offset, encoderKey, pulseKey }: TravelBinding): TravelSnapshot {
    const wasm = this.wasm
    return { encoderKey, pulseKey, speed: wasm.travel_speed(offset), pitch: wasm.travel_pitch(offset),
      odo: wasm.travel_odo(offset), since: wasm.travel_since(offset), pulse: !!wasm.travel_pulse(offset) }
  }

  /** A live edit or backend handoff advances on the next command. */
  restoreDistance({ odo, since }: Pick<TravelSnapshot, 'odo' | 'since'>): TravelBinding {
    return { offset: this.wasm.travel_create(odo, since, 0, 0, false), encoderKey: '', pulseKey: '' }
  }

  /** The saved tag table holds the pulse. The next command advances normally. */
  restoreForCheckpoint({ odo, since, speed, pitch, pulse, encoderKey, pulseKey }: TravelSnapshot): TravelBinding {
    return { offset: this.wasm.travel_create(odo, since, speed, pitch, pulse), encoderKey, pulseKey }
  }

  running(binding: TravelBinding): boolean {
    return this.wasm.travel_speed(binding.offset) !== 0
  }

  stop(binding: TravelBinding): void {
    this.wasm.travel_stop(binding.offset)
  }

  command(binding: TravelBinding, ask: TravelAsk, dt: number, tags: Tags): void {
    binding.encoderKey = ask.encoderKey
    binding.pulseKey = ask.pulseKey
    const pulse = !!this.wasm.travel_command(binding.offset, dt, ask.speed, ask.pitch)
    if (ask.pulseKey) tags[ask.pulseKey] = pulse
    if (ask.encoderKey) tags[ask.encoderKey] = this.wasm.travel_odo(binding.offset)
  }

  /** A waiting part keeps its existing tag table until a value changes. */
  advance({ offset, encoderKey, pulseKey }: TravelBinding, dt: number, tags: Tags | undefined): Tags | undefined {
    const pulse = !!this.wasm.travel_advance(offset, dt)
    const odo = encoderKey ? this.wasm.travel_odo(offset) : 0
    if ((!pulseKey || tags?.[pulseKey] === pulse) && (!encoderKey || tags?.[encoderKey] === odo)) return
    const out: Tags = { ...tags }
    if (pulseKey) out[pulseKey] = pulse
    if (encoderKey) out[encoderKey] = odo
    return out
  }
}
