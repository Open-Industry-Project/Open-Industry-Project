// Rust sends a process image after a completed poll. Only changed
// scene inputs cross the desktop bridge between polls.
import { clientDrivenTags } from '../../core/io/externalIo'
import { s7DrivenTags, s7Endpoint } from '../../core/io/s7Io'
import { slmpDrivenTags, slmpEndpoint } from '../../core/io/slmpIo'
import { describeStats } from '../../plc/link/modbusIo'
import type { TagValue } from '../../plc/types'
import { sameOutputs } from './clientLink'
import type { ExternalPlcLink, ExternalPlcStatus, PlcPollHost, PlcPollState, PollIo } from './externalPlcStatus'

type Tags = Record<string, TagValue>

function retainImage(previous: PlcPollState | undefined, event: PlcPollState) {
  return !event.outputs && previous?.id === event.id && previous.outputs
    ? { ...event, outputs: previous.outputs }
    : event
}

export class NativePollLink implements ExternalPlcLink {
  readonly driven: string[]
  private readonly keys: string[]
  private readonly off: Record<string, number | boolean>
  private readonly held: Tags = Object.create(null)
  private id?: number
  private pending: Tags | null = null
  private state?: PlcPollState
  private received = 0
  private stopped = false
  private failure?: string
  private unsubscribe?: () => void
  private compared?: Record<string, number | boolean>
  private sent?: Record<string, boolean | number>

  constructor(
    private readonly host: PlcPollHost,
    private readonly close: () => Promise<void>,
    private readonly io: PollIo,
    private readonly points: string[],
    private readonly problems: string[],
    private readonly onChange: () => void,
    private readonly stats: (state: Pick<PlcPollState, 'requests' | 'exceptions'>) => string = describeStats,
  ) {
    if (io.protocol === 'slmp' || io.protocol === 's7') {
      this.driven = io.protocol === 's7' ? s7DrivenTags(io) : slmpDrivenTags(io)
      this.keys = io.points.filter(p => p.dir === 'toPlc').map(p => p.tag)
      this.off = Object.fromEntries(io.points.filter(p => p.dir === 'fromPlc').map(p => [p.tag, p.type === 'BOOL' ? false : 0]))
    } else {
      this.driven = clientDrivenTags(io)
      this.keys = io.points.filter(p => p.area === 'holdingRegister').map(p => p.tag)
      this.off = Object.fromEntries(io.points.filter(p => p.area === 'inputRegister').map(p => [p.tag, p.bit === undefined ? 0 : false]))
    }
  }

  async start(initial: Readonly<Tags>) {
    // The event stream can deliver a completed poll before the start reply.
    let early: PlcPollState | undefined
    this.unsubscribe = this.host.onState(event => {
      if (!event) {
        this.failure = 'Native services disconnected'
        this.onChange()
      } else if (this.id === undefined) early = retainImage(early, event)
      else this.update(event)
    })
    const { id, error } = await this.host.start({ ...this.io, initial: this.changed(initial) ?? {} })
    if (this.stopped) return
    if (error || !id) {
      this.unsubscribe()
      this.unsubscribe = undefined
      this.failure = error || 'PLC session unavailable'
      this.onChange()
      return
    }
    this.id = id
    if (this.pending) this.host.latch(id, this.pending)
    this.pending = null
    if (early) this.update(early)
  }

  private update(event: PlcPollState) {
    if (event.id !== this.id) return
    const previous = this.state
    this.state = retainImage(previous, event)
    this.received = performance.now()
    if (previous?.connected !== event.connected || previous?.stale !== event.stale
        || previous?.refusing !== event.refusing || previous?.error !== event.error) {
      this.onChange()
    }
  }

  private changed(tags: Readonly<Tags>) {
    let delta: Tags | undefined
    for (const name of this.keys) {
      const value = tags[name]
      if (value === undefined || Object.is(value, this.held[name])) continue
      this.held[name] = value
      delta ??= Object.create(null) as Tags
      delta[name] = this.io.protocol === 'slmp' && typeof value === 'string' ? Number(value) || 0 : value
    }
    return delta
  }

  exchange(tags: Readonly<Tags> | null) {
    if (this.stopped) return null
    if (tags && !this.failure) {
      const delta = this.changed(tags)
      if (delta && this.id !== undefined) this.host.latch(this.id, delta)
      else if (delta) Object.assign(this.pending ??= Object.create(null) as Tags, delta)
    }
    const out = this.failure || this.state?.stale ? this.off : this.state?.outputs ?? this.off
    if (out === this.compared) return null
    this.compared = out
    if (sameOutputs(this.driven, this.sent, out)) return null
    this.sent = out
    return out
  }

  status(): ExternalPlcStatus {
    const { state } = this
    const active = !this.stopped && !this.failure && state?.connected
    const { io } = this
    const endpoint = io.protocol === 's7' ? s7Endpoint(io)
      : io.protocol === 'slmp' ? slmpEndpoint(io) : `${io.host}:${io.port}`
    return {
      mode: io.protocol === 'modbus-tcp-client' ? 'poll' : io.protocol, endpoint, masters: active ? [endpoint] : [],
      state: this.stopped ? 'off' : this.failure ? 'failed' : active && !state?.refusing ? 'polling' : 'starting',
      requests: this.stats(state ?? { requests: {}, exceptions: 0 }),
      sinceLastRequestMs: state?.sinceLastRequestMs == null ? null : state.sinceLastRequestMs + Math.floor(performance.now() - this.received),
      stale: this.failure ? !!state : state?.stale ?? false, error: this.failure ?? state?.error ?? null,
      ...(state?.failure && !this.failure && { failure: state.failure }),
      driven: this.driven, points: this.points, problems: this.problems,
    }
  }

  async stop() {
    if (this.stopped) return
    this.stopped = true
    this.unsubscribe?.()
    await this.close()
  }
}
