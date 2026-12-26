import { describe, expect, it } from 'vitest'
import type { BoxFrame } from '../core/frame'
// @ts-expect-error the server is plain JavaScript, with no types of its own
import { LiveRelay, MAX_DELTA_CHARS, MAX_SNAPSHOT_CHARS } from '../../server/liveRelay.mjs'
import { LIVE_FRAME_MS, LIVE_GRACE_MS, LIVE_MAX_DELTA_CHARS, LIVE_MAX_QUEUED_BYTES, LIVE_MAX_SNAPSHOT_CHARS, LiveShareReceiver, LiveShareSender, parseLiveMessage } from './liveShare'

const frame = (simTime: number, xs: number[]): BoxFrame => ({
  count: xs.length,
  ids: new Uint32Array(xs.map((_, i) => i + 1)),
  positions: new Float32Array(xs.flatMap((x) => [x, 0, 0])),
  quats: new Float32Array(xs.flatMap(() => [0, 0, 0, 1])),
  halfExtents: new Float32Array(xs.flatMap(() => [0.1, 0.1, 0.1])),
  colors: new Float32Array(xs.flatMap(() => [1, 1, 1])),
  kinds: new Uint8Array(xs.length),
  partIds: xs.map(() => null),
  simTime,
})

const kindOf = (p: string): string => parseLiveMessage(p)!.kind
/** hand a server message to a sender or receiver */
const deliver = (to: { accept(kind: string, stream: string, body: string): void }, p: string): void => {
  const m = parseLiveMessage(p)!
  to.accept(m.kind, m.stream, m.body)
}

describe('live share sender', () => {
  it('announces its run, and sends nothing until someone follows', () => {
    let now = 0
    const sent: string[] = []
    const sender = new LiveShareSender((p) => sent.push(p), () => now)
    expect(sent).toEqual([`live2|a|${sender.stream}|`])
    for (let k = 0; k < 50; k++) {
      now += LIVE_FRAME_MS
      sender.push(frame(k, [k]))
    }
    expect(sent.length).toBe(1)
  })

  it('on a request, sends the frame and then a snapshot of the same moment; frames go on while followed', () => {
    let now = 0
    const sent: string[] = []
    const sender = new LiveShareSender((p) => sent.push(p), () => now)
    sent.length = 0
    sender.accept('q', sender.stream, '')
    sender.accept('w', sender.stream, '1')
    now += LIVE_FRAME_MS
    sender.push(frame(1, [1]))
    expect(sent.map(kindOf)).toEqual(['d', 's'])
    now += LIVE_FRAME_MS
    sender.push(frame(2, [2]))
    expect(sent.map(kindOf)).toEqual(['d', 's', 'd'])
    // a message about another run changes nothing
    sender.accept('w', 'other', '0')
    expect(sender.followers).toBe(1)
  })

  it('keeps sending a while after the last follower leaves, then stops', () => {
    let now = 0
    const sent: string[] = []
    const sender = new LiveShareSender((p) => sent.push(p), () => now)
    sender.accept('w', sender.stream, '1')
    sender.accept('w', sender.stream, '0')
    sent.length = 0
    for (let t = 0; t < LIVE_GRACE_MS * 2; t += LIVE_FRAME_MS) {
      now += LIVE_FRAME_MS
      sender.push(frame(now / 1000, [now]))
    }
    const n = sent.length
    expect(n).toBeGreaterThan(LIVE_GRACE_MS / LIVE_FRAME_MS - 5)
    expect(n).toBeLessThan(LIVE_GRACE_MS / LIVE_FRAME_MS + 5)
  })

  it('skips frames while its socket is backed up, but never a wanted snapshot', () => {
    let now = 0
    let queued = 0
    const sent: string[] = []
    const sender = new LiveShareSender((p) => sent.push(p), () => now, () => queued)
    sender.accept('w', sender.stream, '1')
    sent.length = 0
    queued = LIVE_MAX_QUEUED_BYTES + 1
    now += LIVE_FRAME_MS
    sender.push(frame(1, [1]))
    expect(sent).toEqual([])
    sender.accept('q', sender.stream, '')
    now += LIVE_FRAME_MS
    sender.push(frame(2, [2]))
    expect(sent.map(kindOf)).toEqual(['d', 's'])
  })
})

describe('live share receiver', () => {
  it('follows one run at a time, drawing it from its snapshot on', () => {
    let now = 0
    const out: string[] = []
    const sender = new LiveShareSender((p) => out.push(p), () => now)
    const asks: string[] = []
    const got: number[] = []
    let ended = 0
    const viewer = new LiveShareReceiver((p) => asks.push(p), { frame: (f) => got.push(f.positions[0]!), end: () => ended++ }, () => now)
    viewer.follow(sender.stream)
    expect(asks).toEqual([`live2|f|${sender.stream}|`])
    // the server asks the runner for a snapshot; frames before it are not drawn
    sender.accept('q', sender.stream, '')
    sender.accept('w', sender.stream, '1')
    out.length = 0
    for (let k = 1; k <= 40; k++) {
      now += LIVE_FRAME_MS
      sender.push(frame(k, [k]))
      for (const p of out.splice(0)) deliver(viewer, p)
    }
    expect(got[0]).toBe(1)
    expect(got[got.length - 1]).toBe(40)
    // following someone else stops this run and says so
    viewer.follow('another')
    expect(asks.slice(1)).toEqual([`live2|u|${sender.stream}|`, 'live2|f|another|'])
    expect(ended).toBe(1)
    // a frame of the run left behind is ignored
    now += LIVE_FRAME_MS
    sender.push(frame(41, [41]))
    for (const p of out.splice(0)) deliver(viewer, p)
    expect(got[got.length - 1]).toBe(40)
  })

  it('a missed delta asks to be caught up, once a second at most', () => {
    let now = 0
    const out: string[] = []
    const sender = new LiveShareSender((p) => out.push(p), () => now)
    const asks: string[] = []
    const viewer = new LiveShareReceiver((p) => asks.push(p), { frame: () => {}, end: () => {} }, () => now)
    viewer.follow(sender.stream)
    sender.accept('q', sender.stream, '')
    sender.accept('w', sender.stream, '1')
    out.length = 0
    for (let k = 0; k < 10; k++) {
      now += LIVE_FRAME_MS
      sender.push(frame(k, [k]))
    }
    const [, snap, ...deltas] = out
    deliver(viewer, snap!)
    deliver(viewer, deltas[0]!)
    deliver(viewer, deltas[2]!) // skipped one
    deliver(viewer, deltas[3]!)
    expect(asks.slice(1)).toEqual([`live2|r|${sender.stream}|`])
  })

  it('the end of the followed run stops drawing it', () => {
    let ended = 0
    const viewer = new LiveShareReceiver(() => {}, { frame: () => {}, end: () => ended++ })
    viewer.follow('a')
    viewer.accept('e', 'b', '')
    expect(ended).toBe(0)
    viewer.accept('e', 'a', '')
    // nothing was drawn yet, so nothing to stop; the stream is still the one asked for
    expect(ended).toBe(0)
    expect(viewer.following).toBe('a')
  })
})

describe('a large run, through the server\'s relay', () => {
  /** text that does not compress to nothing: the same on every run */
  const noise = (n: number, seed: number): string => {
    let x = seed
    let out = ''
    while (out.length < n) {
      x = (Math.imul(x, 1664525) + 1013904223) >>> 0
      out += x.toString(36)
    }
    return out.slice(0, n)
  }
  /** a runner and a viewer on a real relay, which throws for a message the server would drop the runner over */
  function shared() {
    const s = { now: 0, tooLarge: 0, seen: null as Readonly<Record<string, unknown>> | null, x: 0 }
    const relay = new LiveRelay(() => s.now)
    const wire: [string, string][] = []
    const toRelay = (key: string, p: string): void => {
      const out = relay.handle('room', p, { readOnly: key === 'viewer', key }) as { reply?: string[]; send?: Map<string, string[]> }
      for (const m of out.reply ?? []) wire.push([key, m])
      for (const [k, list] of out.send ?? []) for (const m of list) wire.push([k, m])
    }
    const sender = new LiveShareSender((p) => toRelay('runner', p), () => s.now, undefined, () => s.tooLarge++)
    const viewer = new LiveShareReceiver((p) => toRelay('viewer', p), { frame: (f, w) => { s.x = f.positions[0]!; s.seen = w }, end: () => {} }, () => s.now)
    const settle = (): void => { for (let m = wire.shift(); m; m = wire.shift()) deliver(m[0] === 'runner' ? sender : viewer, m[1]) }
    viewer.follow(sender.stream)
    settle()
    const push = (x: number, watch: Record<string, number | string>): void => {
      s.now += LIVE_FRAME_MS
      sender.push(frame(s.now / 1000, [x]), watch)
      settle()
    }
    return { s, push }
  }

  it('keeps to the limits the server has', () => {
    expect([LIVE_MAX_DELTA_CHARS, LIVE_MAX_SNAPSHOT_CHARS]).toEqual([MAX_DELTA_CHARS, MAX_SNAPSHOT_CHARS])
  })

  it('a program of 50,000 values is watched, not refused', () => {
    const { s, push } = shared()
    const values: Record<string, number> = {}
    for (let i = 0; i < 50_000; i++) values[`Main.Zones[${i}].Count`] = i
    push(1, values)
    expect(s.seen).toEqual(values)
    push(2, { ...values, 'Main.Zones[7].Count': -1 })
    expect(s.x).toBe(2)
    expect(s.seen!['Main.Zones[7].Count']).toBe(-1)
  })

  it('a change over the delta limit reaches a viewer already watching, by a snapshot', () => {
    const { s, push } = shared()
    push(1, { a: 'small' })
    expect(s.seen).toEqual({ a: 'small' })
    const big = { a: noise(2_000_000, 1) }
    s.now += 2000
    push(2, big)
    push(3, big) // the gap is found here
    expect(s.x).toBe(3)
    expect(s.seen).toEqual(big)
    expect(s.tooLarge).toBe(0)
  })

  it('a run over the snapshot limit is not sent, and says so once', () => {
    const { s, push } = shared()
    const huge = { a: noise(13_000_000, 1) }
    push(1, huge)
    push(2, huge)
    expect(s.seen).toBeNull()
    expect(s.tooLarge).toBe(1)
  })
})
