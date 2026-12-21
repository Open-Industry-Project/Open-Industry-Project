// Run real Modbus requests and editor frames in memory. No network or PLC required.
import assert from 'node:assert/strict'
import { createServer } from './lib/cliVite.mjs'
import { lockDownForParts } from './lib/cliLockdown.mjs'

const rounds = 21
const warmup = 5
const rows = []

function fixture(width) {
  const points = []
  const initial = {}
  for (let address = 0; address < width; address++) {
    const sensor = 'Eye[' + address + ']'
    points.push({ tag: sensor, area: 'discreteInput', address }, { tag: 'Lamp[' + address + ']', area: 'coil', address })
    initial[sensor] = !!(address & 1)
  }
  const last = width - 1
  const eye = 'Eye[' + last + ']'
  const lamp = 'Lamp[' + last + ']'
  const frames = [initial, { ...initial, [eye]: !initial[eye] }].map(machine => ({ tags: { machine } }))
  const writes = [0, 255].map(high => ({
    id: 1,
    bytes: Uint8Array.of(0, 3, 0, 0, 0, 6, 1, 5, last >> 8, last & 255, high, 0),
  }))
  return { io: { protocol: 'modbus-tcp-server', host: '127.0.0.1', port: 5020, points }, initial, eye, lamp, frames, writes }
}

const vite = await createServer()
try {
  await lockDownForParts(vite)
  const { PlcLinkState, exchangeFrame, plcImage } = await vite.ssrLoadModule('/src/editor/controller/plcLinks.ts')
  const { ExternalPlcSession } = await vite.ssrLoadModule('/src/editor/links/externalPlc.ts')
  for (const width of [1, 10_000]) {
    const { io, initial, eye, lamp, frames, writes } = fixture(width)
    for (const mode of ['settled', 'repeat write', 'coil write', 'sensor change']) {
      const state = new PlcLinkState()
      let connect, receive, delivered, reply
      let replies = 0
      let publications = 0
      const sim = { setTags(tags) { delivered = tags; publications++ } }
      const host = {
        onConnection(fn) { connect = fn; return () => {} },
        onData(fn) { receive = fn; return () => {} },
        write(_id, bytes) {
          reply = bytes
          replies++
        },
        listen: async () => ({ error: '' }),
        close: async () => {},
      }
      const session = new ExternalPlcSession(host, io, [], () => {}, () => 50)
      state.externalSession = session
      await session.start(initial)
      connect({ id: 1, remote: 'in memory', open: true })
      const samples = []
      const count = width === 1 || mode === 'settled' || mode === 'repeat write' ? 2_000 : 40
      for (let batch = 0; batch < warmup + rounds; batch++) {
        let observed = 0
        const start = performance.now()
        for (let i = 0; i < count; i++) {
          if (mode === 'coil write') receive(writes[i & 1])
          if (mode === 'repeat write') receive(writes[1])
          const frame = frames[mode === 'sensor change' ? i & 1 : 0]
          exchangeFrame(state, sim, frame.tags)
          const shown = plcImage(state, null, frame)
          observed += Number(shown[eye]) + 2 * Number(shown[lamp]) + 4 * Number(delivered[lamp])
        }
        const us = (performance.now() - start) * 1000 / count
        const eyes = mode === 'sensor change' ? count / 2 : Number(initial[eye]) * count
        const on = mode === 'coil write' ? count / 2 : mode === 'repeat write' ? count : 0
        assert.equal(observed, eyes + 6 * on)
        if (batch >= warmup) samples.push(us)
      }
      const requests = mode.endsWith('write') ? count * (warmup + rounds) : 0
      assert.equal(replies, requests)
      if (requests) assert.deepEqual(reply, writes[1].bytes)
      assert.equal(session.io.stats.requests[5] ?? 0, requests)
      assert.equal(session.io.stats.exceptions, 0)
      assert.equal(publications, mode === 'coil write' ? requests : 1)
      assert.equal(Boolean(session.io.image.discreteInputs[width - 1]), mode === 'sensor change' ? !initial[eye] : initial[eye])
      samples.sort((a, b) => a - b)
      rows.push({ pairs: width, mode, 'median µs/frame': +samples[Math.floor(rounds / 2)].toFixed(3), frames: count * rounds })
      await session.stop()
    }
  }
  console.table(rows)
} finally {
  await vite.close()
}
