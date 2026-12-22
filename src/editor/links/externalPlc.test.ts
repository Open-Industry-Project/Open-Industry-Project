import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { modbusClientFromTags } from '../../core/io/externalIo'
import type { PartPackage } from '../../core/parts/partPackage'
import { clearPackages, registerPackage } from '../../core/parts/partRegistry'
import type { PartInstance } from '../../core/types'
import { ModbusImage, ModbusStream } from '../../plc/link/modbusServer'
import {
  CLIENT_ANSWER_MS,
  CLIENT_POLL_MS,
  CLIENT_RETRY_MS,
  deriveClientIo,
  deriveExternalIo,
  describePoint,
  ExternalPlcClientSession,
  ExternalPlcEipSession,
  ExternalPlcOpcUaSession,
  ExternalPlcSession,
  flattenFrameTags,
  modbusClientLink,
  plannedLink,
  watchedPoints,
  watchRefusal,
  deriveS7Io,
  plcTagListOf,
  POLL_TIMEOUT_MS,
  readAdsTagList,
  readEipTagList,
  readOpcUaTagList,
  statusHint,
  statusLine,
} from './externalPlc'
import type { AdsHost, ConnectionFailure, EipHost, OpcUaHost, PlcIoHost } from './externalPlc'
import type { PlcPollState } from './externalPlcStatus'
import { BROWSE_LINK, plcIoForLink } from './linkHosts'
import { readPlcVariables } from './plcVariables'
import { MAX_SCENE_PLCS } from '../../core/scene/scenePlcs'
import type { EipPoint } from '../../core/io/eip'
import type { OpcUaPoint } from '../../core/io/opcUa'
import { DEFAULT_EXTERNAL_PLC, sanitizeExternalPlc } from '../store/storePrefs'
import { PACKAGE_FORMAT } from '../../core/parts/partPackage'

/** The desktop socket, in memory: a test plays the PLC's Modbus master by calling `connect` and `send`. */
function fakeHost(listenError = '', failure?: ConnectionFailure) {
  const conn = new Set<(e: { id: number; remote: string; open: boolean }) => void>()
  const data = new Set<(e: { id: number; bytes: Uint8Array }) => void>()
  const log = { listened: [] as { host: string; port: number }[], written: [] as { id: number; bytes: number[] }[], dropped: [] as number[], closed: 0 }
  const host: PlcIoHost = {
    listen: async (opts) => {
      log.listened.push(opts)
      return { error: listenError, ...(failure && { failure }) }
    },
    connect: async () => ({ error: 'this host only listens', id: 0 }),
    close: async () => {
      log.closed++
    },
    onConnection: (cb) => {
      conn.add(cb)
      return () => conn.delete(cb)
    },
    onData: (cb) => {
      data.add(cb)
      return () => data.delete(cb)
    },
    write: (id, bytes) => log.written.push({ id, bytes: [...bytes] }),
    drop: (id) => log.dropped.push(id),
  }
  const connect = (id: number, open = true) => conn.forEach((cb) => cb({ id, remote: `10.0.0.${id}:5000${id}`, open }))
  const send = (id: number, bytes: number[]) => data.forEach((cb) => cb({ id, bytes: Uint8Array.from(bytes) }))
  return { host, log, connect, send, listeners: () => conn.size + data.size }
}

/** a Modbus TCP request frame */
const frame = (tid: number, body: number[]) => [tid >> 8, tid & 0xff, 0, 0, 0, body.length + 1, 1, ...body]

const IO = {
  protocol: 'modbus-tcp-server' as const,
  host: '127.0.0.1',
  port: 5020,
  points: [
    { tag: '%IX100.0', area: 'discreteInput' as const, address: 800 },
    { tag: '%QX100.0', area: 'coil' as const, address: 800 },
  ],
}

describe('an external PLC session', () => {
  it('listens where the table says, and answers a master from the scene\'s tags', async () => {
    const h = fakeHost()
    const session = new ExternalPlcSession(h.host, IO, [], () => {})
    await session.start({ '%IX100.0': true })
    expect(h.log.listened).toEqual([{ host: '127.0.0.1', port: 5020 }])
    expect(session.status()).toMatchObject({ state: 'listening', endpoint: '127.0.0.1:5020', driven: ['%QX100.0'] })
    h.connect(1)
    expect(session.status().masters).toEqual(['10.0.0.1:50001'])
    // FC2: read 1 discrete input at 800 -> the sensor, which was on before the first frame
    h.send(1, frame(7, [0x02, 0x03, 0x20, 0x00, 0x01]))
    expect(h.log.written).toEqual([{ id: 1, bytes: [0, 7, 0, 0, 0, 4, 1, 0x02, 0x01, 0x01] }])
  })

  // A PLC that stops answering leaves its last outputs in the image. Holding them runs the line forever on
  // a value nobody drives - the case being: you stop the PLC to edit its program. These pin the fail-safe.
  describe('the watchdog: when the PLC stops answering', () => {
    /** a session on a clock the test moves by hand, with the coil already written on */
    const running = async () => {
      const h = fakeHost()
      let clock = 1_000_000
      const session = new ExternalPlcSession(h.host, IO, [], () => {}, () => clock)
      await session.start({})
      h.connect(1)
      h.send(1, frame(1, [0x05, 0x03, 0x20, 0xff, 0x00])) // FC5: coil 800 ON
      expect(session.exchange({})).toEqual({ '%QX100.0': true })
      return { h, session, tick: (ms: number) => (clock += ms) }
    }

    it('holds the values while the polls keep coming', async () => {
      const { h, session, tick } = await running()
      for (let i = 0; i < 5; i++) {
        tick(POLL_TIMEOUT_MS - 1)
        h.send(1, frame(2, [0x02, 0x03, 0x20, 0x00, 0x01])) // a poll, which re-arms the watchdog
        expect(session.exchange({})).toBeNull() // nothing changed: the belt stays on
      }
      expect(session.status().stale).toBe(false)
    })

    it('acknowledges repeated writes and keeps the watchdog live without republishing the bank', async () => {
      const { h, session, tick } = await running()
      const revision = session.io.image.revision
      for (let i = 2; i <= 6; i++) {
        tick(POLL_TIMEOUT_MS - 1)
        h.send(1, frame(i, [5, 3, 32, 255, 0]))
        expect(session.exchange(null)).toBeNull()
      }
      expect(session.status()).toMatchObject({ stale: false, plcWrites: 6, sinceLastRequestMs: 0 })
      expect(h.log.written).toHaveLength(6)
      expect(session.io.image.revision).toBe(revision)
      tick(POLL_TIMEOUT_MS + 1)
      expect(session.exchange(null)).toEqual({ '%QX100.0': false })
      h.send(1, frame(7, [5, 3, 32, 255, 0]))
      expect(session.exchange(null)).toEqual({ '%QX100.0': true })
    })

    it('drives the outputs off once the polls stop, and says so', async () => {
      const { session, tick } = await running()
      tick(POLL_TIMEOUT_MS + 1)
      expect(session.exchange({})).toEqual({ '%QX100.0': false })
      expect(session.status()).toMatchObject({ stale: true, sinceLastRequestMs: POLL_TIMEOUT_MS + 1 })
    })

    it('takes the PLC back the moment it polls again', async () => {
      const { h, session, tick } = await running()
      tick(POLL_TIMEOUT_MS + 1)
      expect(session.exchange({})).toEqual({ '%QX100.0': false })
      h.send(1, frame(3, [0x02, 0x03, 0x20, 0x00, 0x01]))
      expect(session.exchange({})).toEqual({ '%QX100.0': true }) // the image kept it: no rewrite needed
      expect(session.status().stale).toBe(false)
    })

    it('does not wait for the timeout when the connection drops', async () => {
      const { h, session } = await running()
      h.connect(1, false)
      expect(session.exchange({})).toEqual({ '%QX100.0': false })
      expect(session.status()).toMatchObject({ stale: true, masters: [] })
    })

    it('is not armed before the PLC has ever polled, which is not a fault', async () => {
      const h = fakeHost()
      let clock = 1_000_000
      const session = new ExternalPlcSession(h.host, IO, [], () => {}, () => clock)
      await session.start({})
      clock += POLL_TIMEOUT_MS * 10
      expect(session.exchange({})).toEqual({ '%QX100.0': false }) // off because nothing wrote it, not a fault
      expect(session.status()).toMatchObject({ stale: false, sinceLastRequestMs: null })
    })

    it('tells the dock the moment it trips, without waiting for a poll of the status', async () => {
      const h = fakeHost()
      let clock = 1_000_000
      let changes = 0
      const session = new ExternalPlcSession(h.host, IO, [], () => changes++, () => clock)
      await session.start({})
      h.connect(1)
      h.send(1, frame(1, [0x05, 0x03, 0x20, 0xff, 0x00]))
      session.exchange({})
      const before = changes
      clock += POLL_TIMEOUT_MS + 1
      session.exchange({})
      expect(changes).toBe(before + 1)
    })
  })

  it('hands the parts what the PLC wrote, only when it changed', async () => {
    const h = fakeHost()
    const session = new ExternalPlcSession(h.host, IO, [], () => {})
    await session.start({})
    h.connect(1)
    expect(session.exchange({ '%IX100.0': false })).toEqual({ '%QX100.0': false })
    expect(session.exchange({ '%IX100.0': false })).toBeNull() // nothing new: nothing posted
    h.send(1, frame(1, [0x05, 0x03, 0x20, 0xff, 0x00])) // FC5: coil 800 ON
    expect(session.exchange({ '%IX100.0': true })).toEqual({ '%QX100.0': true })
    expect(session.status().requests).toBe('FC5 x1')
    const revision = session.io.image.revision
    h.connect(2)
    h.send(2, frame(7, [0x05, 0x03, 0x20, 0xff, 0x00]))
    expect(session.io.image.revision).toBe(revision)
    expect(session.exchange(null)).toBeNull()
    expect(session.status()).toMatchObject({ requests: 'FC5 x2', plcWrites: 2 })
  })

  it('closes a connection that is not Modbus, and says so', async () => {
    const h = fakeHost()
    const changes: string[] = []
    const session = new ExternalPlcSession(h.host, IO, [], () => changes.push(session.status().state))
    await session.start({})
    h.connect(3)
    h.send(3, [0, 1, 0, 0, 0x40, 0, 1]) // a length Modbus TCP cannot have
    expect(h.log.dropped).toEqual([3])
    expect(session.status().error).toMatch(/closed a connection from 10.0.0.3:50003: a frame declared 16384 bytes/)
    h.connect(3, false)
    expect(session.status().masters).toEqual([])
    expect(changes.length).toBeGreaterThan(0)
  })

  it('reports a port that would not open', async () => {
    const h = fakeHost('port 5020 is already in use on 127.0.0.1')
    const session = new ExternalPlcSession(h.host, IO, [], () => {})
    await session.start({})
    expect(session.status()).toMatchObject({ state: 'failed', error: 'port 5020 is already in use on 127.0.0.1' })
  })

  it('stops listening and lets go of the host', async () => {
    const h = fakeHost()
    const session = new ExternalPlcSession(h.host, IO, [], () => {})
    await session.start({})
    expect(h.listeners()).toBe(2)
    await session.stop()
    await session.stop() // twice is harmless
    expect(h.log.closed).toBe(1)
    expect(h.listeners()).toBe(0)
    expect(session.status().state).toBe('off')
  })
})

describe('the table a scene makes', () => {
  const SENSOR: PartPackage = {
    format: PACKAGE_FORMAT,
    id: 't.sensor',
    name: 't.sensor', commsParam: 'enableComms',
    params: { enableComms: { type: 'boolean', default: false }, tag: { type: 'tag', dir: 'out', stType: 'BOOL', default: '' } },
    behavior: 'definePart({step(){}})',
    geometry: { kind: 'rig', links: [{ name: 'deck', shape: { kind: 'box', size: [1, 0.1, 1] }, offset: [0, -0.05, 0], conveys: true }], joints: [], bounds: { length: 1, width: 1, top: 0.05, bottom: -0.1 } },
  }
  const MOTOR: PartPackage = { ...SENSOR, id: 't.motor', name: 't.motor', params: { enableComms: { type: 'boolean', default: false }, runTag: { type: 'tag', dir: 'in', stType: 'BOOL', default: '' } } }
  const LASER: PartPackage = { ...SENSOR, id: 't.laser', name: 't.laser', params: { enableComms: { type: 'boolean', default: false }, distanceTag: { type: 'tag', dir: 'out', stType: 'REAL', default: '' } } }
  const part = (id: string, packageId: string, params: Record<string, unknown>) =>
    ({ id, type: 'part', packageId, position: [0, 0, 0], rotationY: 0, params: { enableComms: true, ...params } }) as unknown as PartInstance
  afterEach(() => clearPackages())

  it('serves every addressed tag, on this machine or the network', () => {
    registerPackage(SENSOR)
    registerPackage(MOTOR)
    const parts = [part('e', 't.sensor', { tag: '%IX100.0' }), part('m', 't.motor', { runTag: '%QX100.0' }), part('n', 't.sensor', { tag: 'Named' })]
    const local = deriveExternalIo(parts, { port: 5020, network: false })
    expect(local.io).toEqual({ ...IO, points: [IO.points[1], IO.points[0]] })
    expect(local.problems).toEqual([])
    expect(deriveExternalIo(parts, { port: 502, network: true }).io).toMatchObject({ host: '0.0.0.0', port: 502 })
  })

  it('carries an analog tag in a double word, and the dock says which registers', () => {
    registerPackage(SENSOR)
    registerPackage(LASER)
    const parts = [part('l', 't.laser', { distanceTag: '%ID100' }), part('e', 't.sensor', { tag: '%IX100.0' })]
    const { io, problems } = deriveExternalIo(parts, DEFAULT_EXTERNAL_PLC)
    expect(problems).toEqual([])
    expect(io.points).toContainEqual({ tag: '%ID100', area: 'inputRegister', address: 200, type: 'REAL' })
    expect(io.points.map(describePoint)).toContain('%ID100  input registers 200-201  REAL')
    expect(io.points.map(describePoint)).toContain('%IX100.0  discrete input 800')
  })

  it('names the wiring that cannot be served', () => {
    registerPackage(SENSOR)
    registerPackage(MOTOR)
    const { io, problems } = deriveExternalIo([part('e', 't.sensor', { tag: '%QX0.0' }), part('m', 't.motor', { runTag: '%QX0.0.0' })], DEFAULT_EXTERNAL_PLC)
    expect(io.points).toEqual([])
    expect(problems).toEqual([expect.stringMatching(/^e \(tag\): this part publishes the value, so it is the PLC's input/), expect.stringMatching(/^m \(runTag\): a bit address is byte\.bit/)])
  })
})

describe('supporting pieces', () => {
  it('flattens the frame the way the worker does', () => {
    expect(flattenFrameTags({ a: { x: 1 }, b: { y: true, x: 2, z: 'A-100' } })).toEqual({ x: 2, y: true, z: 'A-100' })
    expect(flattenFrameTags(undefined)).toEqual({})
  })

  it('keeps only valid settings', () => {
    expect(sanitizeExternalPlc({ enabled: true, port: 502, network: 'yes' })).toEqual({ ...DEFAULT_EXTERNAL_PLC, enabled: true, port: 502 })
    expect(sanitizeExternalPlc({ port: 70000 })).toEqual(DEFAULT_EXTERNAL_PLC)
    expect(sanitizeExternalPlc('garbage')).toEqual(DEFAULT_EXTERNAL_PLC)
    expect(sanitizeExternalPlc({ mode: 'poll', plcHost: 'plc-7.local', plcPort: 1502, inputBase: 4, outputBase: 8 })).toEqual({
      ...DEFAULT_EXTERNAL_PLC,
      mode: 'poll',
      plcHost: 'plc-7.local',
      plcPort: 1502,
      inputBase: 4,
      outputBase: 8,
    })
    // a host that could be a URL, a mode nobody knows, and a base past the register space fall back
    expect(sanitizeExternalPlc({ mode: 'both', plcHost: 'http://x/', inputBase: -1, outputBase: 70000 })).toEqual(DEFAULT_EXTERNAL_PLC)
    expect(sanitizeExternalPlc({ mode: 'opcua', opcUaEndpoint: 'opc.tcp://10.0.0.5:4840/plc' })).toMatchObject({ mode: 'opcua', opcUaEndpoint: 'opc.tcp://10.0.0.5:4840/plc' })
    expect(sanitizeExternalPlc({ opcUaEndpoint: 'http://10.0.0.5:4840' }).opcUaEndpoint).toBe(DEFAULT_EXTERNAL_PLC.opcUaEndpoint)
  })
})

// The other topology: the PLC runs a Modbus server device and the simulator polls it. The fake
// PLC here is this repo's own server code answering from a register image, which is how such a device
// behaves: the client writes holding registers (the PLC's inputs) and reads input registers (its outputs).
describe('polling a PLC that serves (a Modbus server device)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  /** A desktop socket whose connections reach a fake PLC server. `refuse` connects fail; `silent` stops it answering. */
  function plcServer() {
    const image = new ModbusImage()
    const conn = new Set<(e: { id: number; remote: string; open: boolean }) => void>()
    const data = new Set<(e: { id: number; bytes: Uint8Array }) => void>()
    const ctl = { refuse: 0, denied: false, silent: false, connects: 0, closed: 0, nextId: 1 }
    let stream: ModbusStream | null = null
    let current = 0
    const host: PlcIoHost = {
      listen: async () => ({ error: 'this host only connects' }),
      connect: async (opts) => {
        ctl.connects++
        if (ctl.denied) return { error: 'Connection denied', denied: true, id: 0 }
        if (ctl.refuse > 0) {
          ctl.refuse--
          return { error: `nothing is listening on ${opts.host}:${opts.port}`, failure: { code: 'ECONNREFUSED', port: opts.port }, id: 0 }
        }
        current = ctl.nextId++
        stream = new ModbusStream(image)
        return { error: '', id: current }
      },
      close: async () => {
        ctl.closed++
      },
      onConnection: (cb) => {
        conn.add(cb)
        return () => conn.delete(cb)
      },
      onData: (cb) => {
        data.add(cb)
        return () => data.delete(cb)
      },
      write: (id, bytes) => {
        if (id !== current || !stream || ctl.silent) return
        for (const reply of stream.push(bytes)) data.forEach((cb) => cb({ id, bytes: reply }))
      },
      drop: () => {},
    }
    /** the PLC closes the connection */
    const hangUp = () => {
      const id = current
      current = 0
      conn.forEach((cb) => cb({ id, remote: 'plc', open: false }))
    }
    return { host, image, ctl, hangUp, listeners: () => conn.size + data.size }
  }

  const TABLE = modbusClientFromTags({ host: '127.0.0.1', port: 502 }, ['%IX0.0', '%QX0.0', { name: '%QD1', type: 'REAL' }]).io

  it('scopes native Modbus events to one approved session and only latches changed sensor tags', async () => {
    const plc = plcServer()
    const latch = vi.fn()
    const unsubscribe = vi.fn()
    let push!: (event: PlcPollState | null) => void
    const event = { id: 7, link: 2, connected: true, sinceLastRequestMs: 0, stale: false, error: null,
      outputs: { '%QX0.0': true, '%QD1': 3 }, requests: { 16: 2, 4: 2 }, exceptions: 0 }
    plc.host.poll = {
      start: async opts => {
        expect(opts.link).toBe(2)
        expect(opts.initial).toEqual({ '%IX0.0': true })
        push(event)
        return { error: '', id: 7 }
      },
      onState(fn) { push = fn; return unsubscribe },
      latch,
    }
    const session = modbusClientLink(plcIoForLink(plc.host, 2), TABLE, [], () => {})
    const begun = session.start({ '%IX0.0': true, private: 42 })
    const off = { '%QX0.0': false, '%QD1': 0 }
    expect(session.exchange({ '%IX0.0': false })).toEqual(off)
    await begun
    expect(session.status()).toMatchObject({ state: 'polling', requests: 'FC4 x2, FC16 x2' })
    expect(session.exchange({ '%IX0.0': false })).toEqual(event.outputs)
    expect(latch).toHaveBeenCalledTimes(1)
    expect(latch).toHaveBeenCalledWith(7, { '%IX0.0': false })
    push({ ...event, outputs: { ...event.outputs, '%QD1': 0 } })
    expect(session.exchange(null)?.['%QD1']).toBe(0)
    push({ ...event, outputs: { ...event.outputs, '%QD1': -0 } })
    expect(session.exchange(null)?.['%QD1']).toBe(-0)
    push(event)
    expect(session.exchange(null)).toEqual(event.outputs)
    expect(latch).toHaveBeenCalledTimes(1)
    expect(plc.ctl.connects).toBe(0)
    push({ ...event, id: 6, outputs: off })
    push({ ...event, link: 1, outputs: off })
    expect(session.exchange({})).toBeNull()
    push({ ...event, stale: true, outputs: off })
    expect(session.status().stale).toBe(true)
    expect(session.exchange({})).toEqual(off)
    push(event)
    expect(session.exchange({})).toEqual(event.outputs)
    push(null)
    expect(session.exchange({})).toEqual(off)
    expect(session.status().state).toBe('failed')
    await session.stop()
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(plc.ctl.closed).toBe(1)
  })

  it('keeps a declined native Modbus connection closed', async () => {
    const plc = plcServer()
    const start = vi.fn(async () => ({ error: 'Connection denied', id: 0, denied: true }))
    plc.host.poll = { start, latch: vi.fn(), onState: () => () => {} }
    const session = modbusClientLink(plc.host, TABLE, [], () => {})
    await session.start({})
    expect(session.status()).toMatchObject({ state: 'failed', error: 'Connection denied' })
    expect(start).toHaveBeenCalledOnce()
    expect(plc.ctl.connects).toBe(0)
    await session.stop()
  })

  it("writes the scene's inputs and reads the PLC's outputs, every cycle", async () => {
    const plc = plcServer()
    const session = new ExternalPlcClientSession(plc.host, TABLE, [], () => {})
    await session.start({ '%IX0.0': true })
    // the first cycle carried the sensor as it stood: %IX0.0 is bit 0 of holding register 0
    expect(plc.image.holdingRegisters[0]).toBe(1)
    expect(session.status()).toMatchObject({ mode: 'poll', state: 'polling', endpoint: '127.0.0.1:502', masters: ['127.0.0.1:502'], driven: ['%QX0.0', '%QD1'] })
    // the PLC drives its outputs: Run in input register 0, a REAL speed in 2-3 (low word first)
    plc.image.inputRegisters[0] = 1
    const v = new DataView(new ArrayBuffer(4))
    v.setFloat32(0, 0.5, true)
    plc.image.inputRegisters[2] = v.getUint16(0, true)
    plc.image.inputRegisters[3] = v.getUint16(2, true)
    await vi.advanceTimersByTimeAsync(CLIENT_POLL_MS)
    expect(session.exchange({ '%IX0.0': false })).toEqual({ '%QX0.0': true, '%QD1': 0.5 })
    await vi.advanceTimersByTimeAsync(CLIENT_POLL_MS)
    expect(plc.image.holdingRegisters[0]).toBe(0)
    expect(session.status().requests).toMatch(/^FC4 x\d+, FC16 x\d+$/)
    expect(session.status().points).toEqual(['%IX0.0  holding register 0 bit 0', '%QX0.0  input register 0 bit 0', '%QD1  input registers 2-3  REAL'])
  })

  it('keeps trying a PLC that is not up yet, and says why it is waiting', async () => {
    const plc = plcServer()
    plc.ctl.refuse = 2
    const session = new ExternalPlcClientSession(plc.host, TABLE, [], () => {})
    await session.start({})
    expect(session.status()).toMatchObject({ state: 'starting', failure: { code: 'ECONNREFUSED', port: 502 }, masters: [] })
    // not armed: the PLC has never answered, so its outputs are off, not a fault
    expect(session.exchange({})).toEqual({ '%QX0.0': false, '%QD1': 0 })
    expect(session.status().stale).toBe(false)
    await vi.advanceTimersByTimeAsync(CLIENT_RETRY_MS * 2 + CLIENT_POLL_MS)
    expect(plc.ctl.connects).toBe(3)
    expect(session.status()).toMatchObject({ state: 'polling', error: null })
    expect(session.status().failure).toBeUndefined()
  })

  it('gives up when the person does not allow the connection, or every retry would ask them again', async () => {
    const plc = plcServer()
    plc.ctl.denied = true
    const session = new ExternalPlcClientSession(plc.host, TABLE, [], () => {})
    await session.start({})
    await vi.advanceTimersByTimeAsync(CLIENT_RETRY_MS * 3)
    expect(plc.ctl.connects).toBe(1)
    expect(session.status()).toMatchObject({ state: 'failed', error: 'Connection denied' })
  })

  it('uses the attempted port for a refused IPv6 connection', async () => {
    const plc = plcServer()
    plc.ctl.refuse = 1
    const session = new ExternalPlcClientSession(plc.host, { ...TABLE, host: '::1', port: 1502 }, [], () => {})
    await session.start({})
    expect(statusHint(session.status(), true)).toContain('refused port 1502:')
    await session.stop()
  })

  it('drives the outputs off when the PLC stops answering, and takes them back when it answers again', async () => {
    const plc = plcServer()
    const session = new ExternalPlcClientSession(plc.host, TABLE, [], () => {})
    plc.image.inputRegisters[0] = 1
    await session.start({})
    expect(session.exchange({})).toMatchObject({ '%QX0.0': true })
    plc.ctl.silent = true // the connection stays open: a stopped program announces nothing
    await vi.advanceTimersByTimeAsync(POLL_TIMEOUT_MS + CLIENT_ANSWER_MS)
    expect(session.exchange({})).toEqual({ '%QX0.0': false, '%QD1': 0 })
    expect(session.status()).toMatchObject({ stale: true, error: expect.stringMatching(/no answer to FC16 within 500 ms/) })
    plc.ctl.silent = false
    await vi.advanceTimersByTimeAsync(CLIENT_ANSWER_MS + CLIENT_POLL_MS * 2)
    expect(session.exchange({})).toMatchObject({ '%QX0.0': true })
    expect(session.status()).toMatchObject({ stale: false, error: null })
  })

  it('does not wait for the timeout when the PLC closes the connection, and reconnects', async () => {
    const plc = plcServer()
    const session = new ExternalPlcClientSession(plc.host, TABLE, [], () => {})
    plc.image.inputRegisters[0] = 1
    await session.start({})
    expect(session.exchange({})).toMatchObject({ '%QX0.0': true })
    plc.hangUp()
    expect(session.exchange({})).toEqual({ '%QX0.0': false, '%QD1': 0 })
    expect(session.status()).toMatchObject({ stale: true, state: 'starting', masters: [], error: 'the PLC closed the connection (127.0.0.1:502)' })
    await vi.advanceTimersByTimeAsync(CLIENT_RETRY_MS + CLIENT_POLL_MS)
    expect(plc.ctl.connects).toBe(2)
    expect(session.exchange({})).toMatchObject({ '%QX0.0': true })
  })

  it('stops polling and lets go of the host', async () => {
    const plc = plcServer()
    const session = new ExternalPlcClientSession(plc.host, TABLE, [], () => {})
    await session.start({})
    await session.stop()
    await session.stop()
    const cycles = session.poller.cycles
    await vi.advanceTimersByTimeAsync(CLIENT_POLL_MS * 10)
    expect(session.poller.cycles).toBe(cycles)
    expect(plc.ctl.closed).toBe(1)
    expect(plc.listeners()).toBe(0)
    expect(session.status()).toMatchObject({ state: 'off', masters: [] })
  })
})

// OPC UA: the PLC's server holds its program's variables by name, and the simulator reads and writes them.
// The fake server here is a tree of variables with a scan (`Run := NOT Eye`), behind the same calls the
// desktop shell makes over OPC UA (`window.oipOpcUa`).
describe('an OPC UA session', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  interface Node {
    path: string[]
    nodeId: string
    dataType: string
    access: number
    /** an array node holds a value per element */
    value: boolean | number | string | (boolean | number | string)[]
  }

  function uaServer() {
    const nodes: Node[] = [
      { path: ['DeviceSet', 'PLC', 'Programs', 'Main', 'Eye'], nodeId: 'ns=4;s=Main.Eye', dataType: 'ns=0;i=1', access: 3, value: false },
      { path: ['DeviceSet', 'PLC', 'Programs', 'Main', 'Run'], nodeId: 'ns=4;s=Main.Run', dataType: 'ns=0;i=1', access: 3, value: true },
      { path: ['DeviceSet', 'PLC', 'Programs', 'Main', 'Speed'], nodeId: 'ns=4;s=Main.Speed', dataType: 'ns=0;i=10', access: 3, value: 0.5 },
    ]
    const ids = new Map<string, Node>()
    let indexed = 0
    const byId = (id: string) => {
      while (indexed < nodes.length) {
        const node = nodes[indexed++]!
        ids.set(node.nodeId, node)
      }
      return ids.get(id)
    }
    const closed = new Set<(e: { why: string }) => void>()
    const ctl = { refuse: 0, connects: 0, closes: 0, browses: 0, up: false }
    const log = { writes: [] as { nodeId: string; builtin: number; value: boolean | number | string; indexRange?: string }[] }
    /** an array node's rank and length, as a server's ValueRank and ArrayDimensions say them */
    const shape = (n: Node | undefined): { rank?: number; dims?: number[] } => (n && Array.isArray(n.value) ? { rank: 1, dims: [n.value.length] } : {})
    const host: OpcUaHost = {
      connect: async () => {
        ctl.connects++
        if (ctl.refuse > 0) {
          ctl.refuse--
          return { error: 'unavailable', failure: { code: 'ECONNREFUSED', port: 4840 } }
        }
        ctl.up = true
        return { error: '' }
      },
      browse: async () => {
        ctl.browses++
        return ctl.up ? { error: '', variables: nodes.map((n) => ({ path: n.path, nodeId: n.nodeId })) } : { error: 'not connected' }
      },
      describe: async ({ nodeIds }) => ({ error: '', nodes: nodeIds.map((id) => ({ dataType: byId(id)?.dataType ?? '', access: byId(id)?.access ?? 0, ...shape(byId(id)) })) }),
      exchange: async ({ writes, reads }) => {
        if (!ctl.up) return { error: 'not connected' }
        const statuses = writes.map((w) => {
          log.writes.push(w)
          const n = byId(w.nodeId)
          if (!n || (n.access & 2) === 0) return 'BadNotWritable'
          if (Array.isArray(n.value)) {
            // one element by index range, counted from 0; this server takes no write past the end
            const at = Number(w.indexRange)
            if (w.indexRange === undefined) return 'BadTypeMismatch'
            if (!(at < n.value.length)) return 'BadIndexRangeNoData'
            n.value[at] = w.value
            return 'Good'
          }
          n.value = w.value
          // the PLC's scan
          if (n.path.at(-1) === 'Eye') byId('ns=4;s=Main.Run')!.value = !w.value
          return 'Good'
        })
        return {
          error: '',
          writes: statuses,
          reads: reads.map((r) => {
            const n = byId(typeof r === 'string' ? r : r.nodeId)
            if (!n) return { value: null, status: 'BadNodeIdUnknown' }
            if (typeof r === 'string' || !Array.isArray(n.value)) return { value: n.value as boolean | number | string, status: 'Good' }
            const v = n.value[Number(r.indexRange)]
            return v === undefined ? { value: null, status: 'BadIndexRangeNoData' } : { value: v, status: 'Good' }
          }),
        }
      },
      close: async () => {
        ctl.closes++
        ctl.up = false
      },
      onClosed: (cb) => {
        closed.add(cb)
        return () => closed.delete(cb)
      },
    }
    const goAway = () => {
      ctl.up = false
      closed.forEach((cb) => cb({ why: 'the connection to the PLC was lost' }))
    }
    return { host, nodes, byId, ctl, log, goAway, listeners: () => closed.size }
  }

  const POINTS: OpcUaPoint[] = [
    { tag: 'Eye', dir: 'toPlc', type: 'BOOL' },
    { tag: 'Main.Run', dir: 'fromPlc', type: 'BOOL' },
    { tag: 'Speed', dir: 'fromPlc', type: 'REAL' },
  ]

  it('finds each tag by name, writes what the parts publish and reads what the PLC drives', async () => {
    const ua = uaServer()
    const session = new ExternalPlcOpcUaSession(ua.host, 'opc.tcp://127.0.0.1:4840', POINTS, [], () => {})
    await session.start({ Eye: true })
    // the first cycle already carried the sensor, and the PLC's rung answered it
    expect(ua.log.writes[0]).toEqual({ nodeId: 'ns=4;s=Main.Eye', builtin: 1, value: true })
    expect(session.exchange({ Eye: true })).toEqual({ 'Main.Run': false, Speed: 0.5 })
    expect(session.status()).toMatchObject({
      mode: 'opcua',
      state: 'polling',
      masters: ['opc.tcp://127.0.0.1:4840'],
      driven: ['Main.Run', 'Speed'],
      points: ['Eye  DeviceSet.PLC.Programs.Main.Eye  Boolean', 'Main.Run  DeviceSet.PLC.Programs.Main.Run  Boolean', 'Speed  DeviceSet.PLC.Programs.Main.Speed  Float'],
      problems: [],
    })
    session.exchange({ Eye: false })
    await vi.advanceTimersByTimeAsync(CLIENT_POLL_MS)
    expect(session.exchange({ Eye: false })).toEqual({ 'Main.Run': true, Speed: 0.5 })
    expect(session.status().requests).toMatch(/^\d+ read\/write cycles$/)
  })

  it('adds a sensor to the next write after its first value and keeps it latched across unchanged frames', async () => {
    const ua = uaServer()
    const session = new ExternalPlcOpcUaSession(ua.host, 'opc.tcp://127.0.0.1:4840', POINTS, [], () => {})
    await session.start({})
    expect(ua.log.writes).toHaveLength(0)
    session.exchange({ Eye: true })
    await vi.advanceTimersByTimeAsync(CLIENT_POLL_MS)
    session.exchange(null)
    await vi.advanceTimersByTimeAsync(CLIENT_POLL_MS)
    session.exchange({ Eye: false })
    await vi.advanceTimersByTimeAsync(CLIENT_POLL_MS)
    expect(ua.log.writes.map(w => w.value)).toEqual([true, true, false])
    expect(session.exchange(null)).toMatchObject({ 'Main.Run': true })
    await session.stop()
  })

  it('binds and exchanges ten thousand elements per direction as an array and as separate nodes', async () => {
    const ua = uaServer()
    const points: OpcUaPoint[] = []
    const initial: Record<string, boolean> = {}
    const seen = new Array<boolean>(10_000).fill(false)
    ua.nodes.push({ path: ['Main', 'Seen'], nodeId: 'ns=4;s=Main.Seen', dataType: 'ns=0;i=1', access: 3, value: seen })
    for (let i = 0; i < seen.length; i++) {
      const tag = `Drive[${i}]`
      ua.nodes.push({ path: ['Main', 'Drive', `[${i}]`], nodeId: `ns=4;s=Main.${tag}`, dataType: 'ns=0;i=6', access: 1, value: i - 20_000 })
      initial[`Seen[${i}]`] = i % 2 === 1
      points.push({ tag: `Seen[${i}]`, dir: 'toPlc', type: 'BOOL' }, { tag, dir: 'fromPlc', type: 'DINT' })
    }
    const session = new ExternalPlcOpcUaSession(ua.host, 'opc.tcp://127.0.0.1:4840', points, [], () => {})
    await session.start(initial)
    const output = session.exchange({})
    const status = session.status()
    expect(status.problems).toEqual([])
    expect(status.points).toHaveLength(20_000)
    expect(session.status().points).toBe(status.points)
    expect(ua.log.writes).toHaveLength(10_000)
    expect(ua.log.writes.at(-1)).toMatchObject({ indexRange: '9999', value: true })
    expect(seen.every((value, i) => value === (i % 2 === 1) && output?.[`Drive[${i}]`] === i - 20_000)).toBe(true)
    ua.goAway()
    expect(session.status().points[0]).toBe('Seen[0]  written to the PLC  BOOL')
    expect(session.exchange({})?.['Drive[9999]']).toBe(0)
    await session.stop()
  })

  it('carries text to and from String nodes, and refuses a text tag on a number or a number tag on a String', async () => {
    const ua = uaServer()
    ua.nodes.push(
      { path: ['DeviceSet', 'PLC', 'Programs', 'Main', 'Label'], nodeId: 'ns=4;s=Main.Label', dataType: 'ns=0;i=12', access: 3, value: '' },
      { path: ['DeviceSet', 'PLC', 'Programs', 'Main', 'Recipe'], nodeId: 'ns=4;s=Main.Recipe', dataType: 'ns=0;i=12', access: 3, value: 'A-100' },
    )
    const points: OpcUaPoint[] = [
      { tag: 'Label', dir: 'toPlc', type: 'STRING' },
      { tag: 'Recipe', dir: 'fromPlc', type: 'STRING' },
      { tag: 'Speed', dir: 'fromPlc', type: 'STRING' },
      { tag: 'Main.Label', dir: 'fromPlc', type: 'DINT' },
    ]
    const session = new ExternalPlcOpcUaSession(ua.host, 'opc.tcp://127.0.0.1:4840', points, [], () => {})
    await session.start({ Label: '0012345' })
    expect(ua.log.writes[0]).toEqual({ nodeId: 'ns=4;s=Main.Label', builtin: 12, value: '0012345' })
    expect(session.exchange({ Label: '0012345' })).toEqual({ Recipe: 'A-100', Speed: '', 'Main.Label': 0 })
    expect(session.status().problems).toEqual([
      'Speed: the parts carry text, and DeviceSet.PLC.Programs.Main.Speed is Float',
      'Main.Label: the parts carry a number, and DeviceSet.PLC.Programs.Main.Label is String',
    ])
    // a tag that holds no text yet is written as an empty one, and a String the PLC left null reads as empty
    ua.byId('ns=4;s=Main.Recipe')!.value = null as unknown as string
    session.exchange({})
    await vi.advanceTimersByTimeAsync(CLIENT_POLL_MS)
    expect(session.exchange({})).toMatchObject({ Recipe: '' })
    await session.stop()
  })

  it('names a tag the PLC does not have, and one it will not let the simulator write, and runs the rest', async () => {
    const ua = uaServer()
    ua.byId('ns=4;s=Main.Eye')!.access = 1
    const points: OpcUaPoint[] = [...POINTS, { tag: 'Missing', dir: 'fromPlc', type: 'BOOL' }]
    const session = new ExternalPlcOpcUaSession(ua.host, 'opc.tcp://127.0.0.1:4840', points, [], () => {})
    await session.start({ Eye: true })
    const problems = session.status().problems
    expect(problems).toContainEqual('the PLC has no tag named Missing')
    expect(problems).toContainEqual(expect.stringMatching(/^Eye: the PLC does not let this client write .*Main\.Eye/))
    expect(session.exchange({})).toEqual({ 'Main.Run': true, Speed: 0.5, Missing: false })
  })

  it('carries one element of an array: by index range where the array is one node, by its own node where it has one', async () => {
    const ua = uaServer()
    const at = ['DeviceSet', 'PLC', 'Programs', 'Main']
    ua.nodes.push(
      // one node holding every element
      { path: [...at, 'Enable'], nodeId: 'ns=4;s=Main.Enable', dataType: 'ns=0;i=1', access: 3, value: [false, false, false, false] },
      { path: [...at, 'Counts'], nodeId: 'ns=4;s=Main.Counts', dataType: 'ns=0;i=4', access: 3, value: [10, 11, 12] },
      // a node per element under the array's, each named by the PLC's own index
      { path: [...at, 'Stops'], nodeId: 'ns=4;s=Main.Stops', dataType: 'ns=0;i=1', access: 3, value: [false, true] },
      { path: [...at, 'Stops', '[1]'], nodeId: 'ns=4;s=Main.Stops[1]', dataType: 'ns=0;i=1', access: 3, value: false },
      { path: [...at, 'Stops', '[2]'], nodeId: 'ns=4;s=Main.Stops[2]', dataType: 'ns=0;i=1', access: 3, value: true },
    )
    const points: OpcUaPoint[] = [
      { tag: 'Enable[2]', dir: 'toPlc', type: 'BOOL' },
      { tag: 'Main.Counts[1]', dir: 'fromPlc', type: 'INT' },
      { tag: 'Stops[2]', dir: 'fromPlc', type: 'BOOL' },
      // refused at bind: the whole array, an element of one value, and one past the end
      { tag: 'Counts', dir: 'fromPlc', type: 'INT' },
      { tag: 'Speed[0]', dir: 'fromPlc', type: 'REAL' },
      { tag: 'Enable[4]', dir: 'toPlc', type: 'BOOL' },
    ]
    const session = new ExternalPlcOpcUaSession(ua.host, 'opc.tcp://127.0.0.1:4840', points, [], () => {})
    await session.start({ 'Enable[2]': true })
    expect(ua.log.writes).toEqual([{ nodeId: 'ns=4;s=Main.Enable', builtin: 1, value: true, indexRange: '2' }])
    expect(ua.byId('ns=4;s=Main.Enable')!.value).toEqual([false, false, true, false])
    expect(session.exchange({ 'Enable[2]': true })).toMatchObject({ 'Main.Counts[1]': 11, 'Stops[2]': true })
    const status = session.status()
    expect(status.points).toEqual(
      expect.arrayContaining([
        'Enable[2]  DeviceSet.PLC.Programs.Main.Enable element 2, counted from 0  Boolean',
        'Main.Counts[1]  DeviceSet.PLC.Programs.Main.Counts element 1, counted from 0  Int16',
        'Stops[2]  DeviceSet.PLC.Programs.Main.Stops.[2]  Boolean',
      ]),
    )
    expect(status.problems).toEqual([
      expect.stringMatching(/^Counts: .*Main\.Counts is an array; name one element of it, like Counts\[0\]$/),
      expect.stringMatching(/^Speed\[0\]: .*Main\.Speed is a single value, not an array$/),
      expect.stringMatching(/^Enable\[4\]: .*Main\.Enable has 4 elements; over OPC UA an index counts from 0/),
    ])
  })

  it('says what to do when the PLC refuses one element of an array', async () => {
    const ua = uaServer()
    // a server that does not say how long its array is: the bind cannot tell the element is past the end
    ua.nodes.push({ path: ['DeviceSet', 'PLC', 'Programs', 'Main', 'Enable'], nodeId: 'ns=4;s=Main.Enable', dataType: 'ns=0;i=1', access: 3, value: [false, false] })
    const describe = ua.host.describe
    ua.host.describe = async (opts) => {
      const r = await describe(opts)
      return { ...r, nodes: r.nodes?.map((n) => (n.rank === 1 ? { ...n, dims: [0] } : n)) }
    }
    const session = new ExternalPlcOpcUaSession(ua.host, 'opc.tcp://127.0.0.1:4840', [{ tag: 'Enable[5]', dir: 'toPlc', type: 'BOOL' }], [], () => {})
    await session.start({ 'Enable[5]': true })
    expect(session.status().problems).toContainEqual(expect.stringMatching(/^Enable\[5\]: .*Main\.Enable has no element 5 \(over OPC UA an index counts from 0, whatever the PLC declares\)$/))
  })

  it('keeps trying a PLC that is not up yet, and says why it waits', async () => {
    const ua = uaServer()
    ua.ctl.refuse = 2
    const session = new ExternalPlcOpcUaSession(ua.host, 'opc.tcp://127.0.0.1:4840', POINTS, [], () => {})
    await session.start({})
    expect(session.status()).toMatchObject({ state: 'starting', error: 'unavailable', failure: { code: 'ECONNREFUSED', port: 4840 }, masters: [] })
    expect(statusHint(session.status(), true)).toContain('OPC UA server is enabled')
    expect(session.exchange({})).toEqual({ 'Main.Run': false, Speed: 0 })
    expect(session.status().stale).toBe(false)
    await vi.advanceTimersByTimeAsync(CLIENT_RETRY_MS * 2 + CLIENT_POLL_MS)
    expect(ua.ctl.connects).toBe(3)
    expect(session.status()).toMatchObject({ state: 'polling', error: null })
    expect(session.status().failure).toBeUndefined()
  })

  it('drives the outputs off when the PLC goes away, and finds the tags again when it is back', async () => {
    const ua = uaServer()
    const session = new ExternalPlcOpcUaSession(ua.host, 'opc.tcp://127.0.0.1:4840', POINTS, [], () => {})
    await session.start({ Eye: false })
    expect(session.exchange({})).toMatchObject({ 'Main.Run': true })
    ua.goAway()
    expect(session.exchange({})).toEqual({ 'Main.Run': false, Speed: 0 })
    expect(session.status()).toMatchObject({ stale: true, state: 'starting', masters: [], error: 'the connection to the PLC was lost' })
    await vi.advanceTimersByTimeAsync(CLIENT_RETRY_MS + CLIENT_POLL_MS)
    expect(ua.ctl.browses).toBe(2) // a PLC that came back may have rebuilt its tree
    expect(session.exchange({})).toMatchObject({ 'Main.Run': true })
    expect(session.status().stale).toBe(false)
  })

  it('does not ask again after the person said no', async () => {
    const ua = uaServer()
    const connect = vi.fn(async () => ({ error: 'Connection denied', denied: true }))
    const session = new ExternalPlcOpcUaSession({ ...ua.host, connect }, 'opc.tcp://127.0.0.1:4840', POINTS, [], () => {})
    await session.start({ Eye: true })
    await vi.advanceTimersByTimeAsync(CLIENT_RETRY_MS * 3)
    expect(connect).toHaveBeenCalledTimes(1)
    expect(session.status()).toMatchObject({ state: 'failed', error: 'Connection denied' })
    await session.stop()
  })

  it('says so when the address is a discovery server, names what it lists, and stops trying', async () => {
    const ua = uaServer()
    let connects = 0
    const lds: OpcUaHost = {
      ...ua.host,
      connect: async () => {
        connects++
        return { error: 'a discovery server, not a PLC', discovery: [{ name: 'Example Soft PLC', urls: ['opc.tcp://plc:4841'] }] }
      },
    }
    const session = new ExternalPlcOpcUaSession(lds, 'opc.tcp://127.0.0.1:4840', POINTS, [], () => {})
    await session.start({})
    expect(session.status()).toMatchObject({
      state: 'failed',
      error: 'opc.tcp://127.0.0.1:4840 is an OPC UA discovery server, not a PLC: it only lists the OPC UA servers on its machine. It knows of Example Soft PLC at opc.tcp://plc:4841. Put that address in the Server field.',
    })
    await vi.advanceTimersByTimeAsync(CLIENT_RETRY_MS * 5)
    expect(connects).toBe(1) // a discovery server does not become a PLC by being asked again
    expect(session.status().problems).toEqual([]) // and the tags are not reported missing
  })

  it('stops, and lets go of the shell', async () => {
    const ua = uaServer()
    const session = new ExternalPlcOpcUaSession(ua.host, 'opc.tcp://127.0.0.1:4840', POINTS, [], () => {})
    await session.start({})
    await session.stop()
    await session.stop()
    const writes = ua.log.writes.length
    await vi.advanceTimersByTimeAsync(CLIENT_POLL_MS * 10)
    expect(ua.log.writes.length).toBe(writes)
    expect(ua.ctl.closes).toBe(1)
    expect(ua.listeners()).toBe(0)
    expect(session.status()).toMatchObject({ state: 'off', masters: [] })
  })

  it('runs with what a browse found when a branch never answered, and names the branch', async () => {
    const ua = uaServer()
    const browse = ua.host.browse
    const host: OpcUaHost = { ...ua.host, browse: async (opts) => ({ ...(await browse(opts)), skipped: ['DeviceSet.Cnc'] }) }
    const session = new ExternalPlcOpcUaSession(host, 'opc.tcp://127.0.0.1:4840', POINTS, [], () => {})
    await session.start({ Eye: false })
    expect(session.status()).toMatchObject({ state: 'polling' })
    expect(session.status().problems).toEqual(["a branch of the PLC's tags did not answer in time (DeviceSet.Cnc); a tag under it reads as missing"])
    expect(session.browsed?.truncated).toBe(true) // the tag picker's list is incomplete
    expect(session.exchange({})).toMatchObject({ 'Main.Run': true })
  })

  it('browses from the start points the link names, and gives the tag picker the list with them', async () => {
    const ua = uaServer()
    const asked: unknown[] = []
    const browse = ua.host.browse
    const host: OpcUaHost = {
      ...ua.host,
      browse: async (opts) => {
        asked.push(opts?.roots)
        return browse(opts)
      },
    }
    const from = ['DeviceSet.PLC.Programs', 'ns=4;s=GVL']
    const session = new ExternalPlcOpcUaSession(host, 'opc.tcp://127.0.0.1:4840', POINTS, [], () => {}, from)
    await session.start({})
    expect(asked).toEqual([[{ path: ['DeviceSet', 'PLC', 'Programs'] }, { nodeId: 'ns=4;s=GVL' }]])
    expect(plcTagListOf(session.endpoint, session.from, session.browsed!)).toMatchObject({ from, state: 'ready' })
    await session.stop()
    asked.length = 0
    const list = await readOpcUaTagList(host, 'opc.tcp://127.0.0.1:4840', ['Programs'], () => true)
    expect(asked).toEqual([[{ path: ['Programs'] }]])
    expect(list).toMatchObject({ from: ['Programs'], state: 'ready' })
  })

  it('says how many tags it has found while a long browse runs, and stops saying it once bound', async () => {
    const ua = uaServer()
    const heard = new Set<(e: { found: number }) => void>()
    let finish = (): void => {}
    const browse = ua.host.browse
    const host: OpcUaHost = {
      ...ua.host,
      browse: async (opts) => {
        await new Promise<void>((resolve) => (finish = resolve))
        return browse(opts)
      },
      onProgress: (cb) => {
        heard.add(cb)
        return () => heard.delete(cb)
      },
    }
    const session = new ExternalPlcOpcUaSession(host, 'opc.tcp://127.0.0.1:4840', POINTS, [], () => {})
    const started = session.start({})
    await vi.advanceTimersByTimeAsync(0)
    heard.forEach((cb) => cb({ found: 1200 }))
    expect(session.status()).toMatchObject({ state: 'starting', reading: 1200 })
    expect(statusLine(session.status(), true, { ...DEFAULT_EXTERNAL_PLC, mode: 'opcua' })).toBe("Reading the PLC's tags at opc.tcp://127.0.0.1:4840: 1200 found so far...")
    finish()
    await started
    expect(session.status().state).toBe('polling')
    expect(session.status().reading).toBeUndefined()
    expect(heard.size).toBe(0)
  })

  it('does not read the tree when every tag is a NodeId', async () => {
    const ua = uaServer()
    const points: OpcUaPoint[] = [
      { tag: 'ns=4;s=Main.Eye', dir: 'toPlc', type: 'BOOL' },
      { tag: 'ns=4;s=Main.Run', dir: 'fromPlc', type: 'BOOL' },
    ]
    const session = new ExternalPlcOpcUaSession(ua.host, 'opc.tcp://127.0.0.1:4840', points, [], () => {})
    await session.start({ 'ns=4;s=Main.Eye': true })
    expect(ua.ctl.browses).toBe(0)
    expect(session.browsed).toBeNull()
    expect(session.status()).toMatchObject({ state: 'polling', problems: [] })
    expect(session.exchange({})).toEqual({ 'ns=4;s=Main.Run': false })
  })
})

// EtherNet/IP: a Logix controller answers each tag by name with its value and CIP type. The fake controller here is a
// tag table with a scan (`Run := NOT Eye`), behind the same calls the desktop shell makes with libplctag
// (`window.oipEip`).
describe('an EtherNet/IP session', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  function logix() {
    const tags: Record<string, { cip: number; value: boolean | number; readOnly?: boolean; remoteErr?: boolean }> = {
      Eye: { cip: 0xc1, value: false },
      Run: { cip: 0xc1, value: true },
      Speed: { cip: 0xca, value: 0.5 },
      Count: { cip: 0xc4, value: 0 },
    }
    // wrongPath: the Ethernet module answers every request itself, "Link Address Not Valid" (CIP 0x01/0x0312), which
    // libplctag reports as BAD_PARAM - the status its simulator gives a missing tag
    const ctl = { up: true, opens: 0, binds: 0, closes: 0, openError: '', wrongPath: false }
    const log = { writes: [] as { name: string; value: boolean | number }[] }
    const down = (n: number) => Array.from({ length: n }, () => 'PLCTAG_ERR_TIMEOUT')
    const host: EipHost = {
      open: async () => {
        ctl.opens++
        return { error: ctl.openError }
      },
      bind: async ({ tags: list }) => {
        ctl.binds++
        if (!ctl.up) return { error: '', tags: list.map(() => ({ status: 'PLCTAG_ERR_TIMEOUT', cip: null })) }
        if (ctl.wrongPath) return { error: '', tags: list.map(() => ({ status: 'PLCTAG_ERR_BAD_PARAM', cip: null })) }
        return { error: '', tags: list.map((t) => (tags[t.name] ? { status: 'ok', cip: tags[t.name]!.cip } : { status: 'PLCTAG_ERR_NOT_FOUND', cip: null })) }
      },
      exchange: async ({ writes, reads }) => {
        if (!ctl.up) return { error: '', writes: down(writes.length), reads: down(reads.length).map((status) => ({ value: null, status })) }
        const statuses = writes.map((w) => {
          log.writes.push(w)
          const t = tags[w.name]
          if (!t) return 'PLCTAG_ERR_NOT_FOUND'
          if (t.readOnly) return 'PLCTAG_ERR_NOT_ALLOWED'
          t.value = w.value
          if (w.name === 'Eye') tags.Run!.value = !w.value // the controller's scan
          return 'ok'
        })
        const read = (n: string) =>
          !tags[n] ? { value: null, status: 'PLCTAG_ERR_NOT_FOUND' } : tags[n]!.remoteErr ? { value: null, status: 'PLCTAG_ERR_REMOTE_ERR' } : { value: tags[n]!.value, status: 'ok' }
        return { error: '', writes: statuses, reads: reads.map(read) }
      },
      close: async () => {
        ctl.closes++
      },
    }
    return { host, tags, ctl, log }
  }

  const POINTS: EipPoint[] = [
    { tag: 'Eye', dir: 'toPlc', type: 'BOOL', bit: false },
    { tag: 'Run', dir: 'fromPlc', type: 'BOOL', bit: false },
    { tag: 'Speed', dir: 'fromPlc', type: 'REAL', bit: false },
  ]

  it('asks for each tag by name, writes what the parts publish and reads what the controller drives', async () => {
    const plc = logix()
    const session = new ExternalPlcEipSession(plc.host, { gateway: '10.0.0.5', path: '1,0', family: 'logix' }, POINTS, [], () => {})
    await session.start({ Eye: true })
    expect(plc.log.writes[0]).toEqual({ name: 'Eye', value: true })
    expect(session.exchange({ Eye: true })).toEqual({ Run: false, Speed: 0.5 })
    expect(session.status()).toMatchObject({
      mode: 'eip',
      state: 'polling',
      endpoint: '10.0.0.5 (path 1,0)',
      masters: ['10.0.0.5 (path 1,0)'],
      driven: ['Run', 'Speed'],
      points: ['Eye  written to the PLC  BOOL', 'Run  read from the PLC  BOOL', 'Speed  read from the PLC  REAL'],
      problems: [],
    })
    session.exchange({ Eye: false })
    await vi.advanceTimersByTimeAsync(CLIENT_POLL_MS)
    expect(session.exchange({ Eye: false })).toEqual({ Run: true, Speed: 0.5 })
    expect(session.status().requests).toMatch(/^\d+ read\/write cycles$/)
  })

  it('names a tag the controller lacks, one of the wrong type, and one it will not let the simulator write, and runs the rest', async () => {
    const plc = logix()
    plc.tags.Eye!.readOnly = true
    const points: EipPoint[] = [...POINTS, { tag: 'Missing', dir: 'fromPlc', type: 'BOOL', bit: false }, { tag: 'Count', dir: 'fromPlc', type: 'BOOL', bit: false }]
    const session = new ExternalPlcEipSession(plc.host, { gateway: '10.0.0.5', path: '1,0', family: 'logix' }, points, [], () => {})
    await session.start({ Eye: true })
    expect(session.status().problems).toEqual([
      'the controller has no tag named Missing',
      'Count: the parts carry a bit, and the controller holds it as DINT',
      expect.stringMatching(/^the controller does not let this client write Eye .*\(on write\)$/),
    ])
    expect(session.exchange({})).toEqual({ Run: true, Speed: 0.5, Missing: false, Count: false })
  })

  it('keeps trying a controller that does not answer, and says why it waits', async () => {
    const plc = logix()
    plc.ctl.up = false
    const session = new ExternalPlcEipSession(plc.host, { gateway: '10.0.0.5', path: '1,0', family: 'logix' }, POINTS, [], () => {})
    await session.start({})
    expect(session.status()).toMatchObject({ state: 'starting', error: expect.stringMatching(/^nothing answered \(PLCTAG_ERR_TIMEOUT\)/) })
    expect(session.exchange({})).toEqual({ Run: false, Speed: 0 })
    expect(session.status().stale).toBe(false) // nothing to de-energise before it ever answered
    plc.ctl.up = true
    await vi.advanceTimersByTimeAsync(CLIENT_RETRY_MS + CLIENT_POLL_MS)
    expect(plc.ctl.opens).toBe(1) // where it is was said once; only the tags are asked for again
    expect(session.status()).toMatchObject({ state: 'polling', error: null })
  })

  it('drives the outputs off when the controller stops answering, and asks for the tags again when it is back', async () => {
    let t = 0
    const plc = logix()
    const session = new ExternalPlcEipSession(plc.host, { gateway: '10.0.0.5', path: '1,0', family: 'logix' }, POINTS, [], () => {}, () => t)
    await session.start({ Eye: false })
    expect(session.exchange({})).toMatchObject({ Run: true })
    plc.ctl.up = false
    t += CLIENT_POLL_MS
    await vi.advanceTimersByTimeAsync(CLIENT_POLL_MS)
    expect(session.exchange({})).toEqual({ Run: false, Speed: 0 })
    expect(session.status()).toMatchObject({ stale: true, state: 'starting', error: 'the controller stopped answering (PLCTAG_ERR_TIMEOUT)' })
    expect(statusLine(session.status(), true, DEFAULT_EXTERNAL_PLC)).toMatch(/^The PLC at 10\.0\.0\.5 \(path 1,0\) stopped answering for 0\.0 s: its outputs are held off/)
    plc.ctl.up = true
    t += CLIENT_RETRY_MS
    await vi.advanceTimersByTimeAsync(CLIENT_RETRY_MS + CLIENT_POLL_MS)
    expect(plc.ctl.binds).toBe(2)
    expect(session.exchange({})).toMatchObject({ Run: true })
    expect(session.status().stale).toBe(false)
  })

  it('says to check the path when the address answers for none of the tags, and binds once the route is right', async () => {
    const plc = logix()
    plc.ctl.wrongPath = true
    const session = new ExternalPlcEipSession(plc.host, { gateway: '10.0.0.5', path: '1,3', family: 'logix' }, POINTS, [], () => {})
    await session.start({})
    const s = session.status()
    expect(s).toMatchObject({ state: 'starting', problems: [] }) // not "no tag named Eye", "... Run", "... Speed"
    expect(statusLine(s, true, DEFAULT_EXTERNAL_PLC)).toBe(
      "Waiting for the PLC at 10.0.0.5 (path 1,3): the address answered, but none of the tags did (Eye, Run, Speed; PLCTAG_ERR_BAD_PARAM). Check the path (1,3: the backplane, then the controller's slot) first: a route to the wrong slot makes every tag look missing, then check the tag names. Trying again every second.",
    )
    expect(session.exchange({})).toEqual({ Run: false, Speed: 0 })
    plc.ctl.wrongPath = false // say, the controller was in the middle of a download
    await vi.advanceTimersByTimeAsync(CLIENT_RETRY_MS + CLIENT_POLL_MS)
    expect(session.status()).toMatchObject({ state: 'polling', error: null, problems: [] })
  })

  it('takes an error the controller answered with as that tag\'s, and keeps the link up', async () => {
    let t = 0
    const plc = logix()
    plc.tags.Run!.remoteErr = true
    const points: EipPoint[] = [{ tag: 'Run', dir: 'fromPlc', type: 'BOOL', bit: false }]
    const session = new ExternalPlcEipSession(plc.host, { gateway: '10.0.0.5', path: '1,0', family: 'logix' }, points, [], () => {}, () => t)
    await session.start({})
    for (let i = 0; i < 5; i++) {
      t += CLIENT_POLL_MS
      await vi.advanceTimersByTimeAsync(CLIENT_POLL_MS)
    }
    expect(plc.ctl.binds).toBe(1) // never taken for a dead controller and asked for again
    expect(session.status()).toMatchObject({ state: 'polling', stale: false, error: null })
    expect(session.status().problems).toEqual([expect.stringMatching(/^Run: the controller refused the request .*\(on read\)$/)])
  })

  it('stops for good when the shell cannot open the link at all', async () => {
    const plc = logix()
    plc.ctl.openError = 'EtherNet/IP needs libplctag, which this build of the app could not load (plctag.dll is missing)'
    const session = new ExternalPlcEipSession(plc.host, { gateway: '10.0.0.5', path: '1,0', family: 'logix' }, POINTS, [], () => {})
    await session.start({})
    expect(session.status()).toMatchObject({ state: 'failed', error: plc.ctl.openError })
    await vi.advanceTimersByTimeAsync(CLIENT_RETRY_MS * 5)
    expect(plc.ctl.opens).toBe(1)
    expect(statusLine(session.status(), true, DEFAULT_EXTERNAL_PLC)).toBe(`Could not connect: ${plc.ctl.openError}`)
  })

  it('stops, and lets go of the shell', async () => {
    const plc = logix()
    const session = new ExternalPlcEipSession(plc.host, { gateway: '10.0.0.5', path: '', family: 'logix' }, POINTS, [], () => {})
    await session.start({})
    expect(session.status().endpoint).toBe('10.0.0.5')
    await session.stop()
    await session.stop()
    const writes = plc.log.writes.length
    await vi.advanceTimersByTimeAsync(CLIENT_POLL_MS * 10)
    expect(plc.log.writes.length).toBe(writes)
    expect(plc.ctl.closes).toBe(1)
    expect(session.status()).toMatchObject({ state: 'off', masters: [] })
  })

  it('sanitizes EtherNet/IP path and family settings', () => {
    const settings = sanitizeExternalPlc({ mode: 'eip', eipGateway: '192.168.1.20', eipPath: '1,2' })
    expect(settings).toMatchObject({ mode: 'eip', eipGateway: '192.168.1.20', eipPath: '1,2' })
    expect(sanitizeExternalPlc({ mode: 'eip', eipPath: '1,0&debug=4' }).eipPath).toBe(DEFAULT_EXTERNAL_PLC.eipPath)
    // the family: Logix unless a known one is given; a Micro800 keeps the path field but is shown (and opened) without it
    expect(settings.eipFamily).toBe('logix')
    expect(sanitizeExternalPlc({ mode: 'eip', eipFamily: 'Micro800&debug=4' }).eipFamily).toBe('logix')
    const micro = sanitizeExternalPlc({ mode: 'eip', eipGateway: '192.168.1.21', eipPath: '1,2', eipFamily: 'micro800' })
    expect(micro).toMatchObject({ eipFamily: 'micro800', eipPath: '1,2' })
  })
})

describe('the table a scene makes for a PLC that serves', () => {
  const SENSOR: PartPackage = {
    format: PACKAGE_FORMAT,
    id: 't.sensor',
    name: 't.sensor', commsParam: 'enableComms',
    params: { enableComms: { type: 'boolean', default: false }, tag: { type: 'tag', dir: 'out', stType: 'BOOL', default: '' } },
    behavior: 'definePart({step(){}})',
    geometry: { kind: 'rig', links: [{ name: 'deck', shape: { kind: 'box', size: [1, 0.1, 1] }, offset: [0, -0.05, 0], conveys: true }], joints: [], bounds: { length: 1, width: 1, top: 0.05, bottom: -0.1 } },
  }
  afterEach(() => clearPackages())

  it("finds each address in the device's register image, from where the device sits", () => {
    registerPackage(SENSOR)
    const parts = [
      { id: 'e', type: 'part', packageId: 't.sensor', position: [0, 0, 0], rotationY: 0, params: { enableComms: true, tag: '%IX8.1' } },
      { id: 'f', type: 'part', packageId: 't.sensor', position: [0, 0, 0], rotationY: 0, params: { enableComms: true, tag: '%IX0.0' } },
    ] as unknown as PartInstance[]
    const settings = { ...DEFAULT_EXTERNAL_PLC, mode: 'poll' as const, plcHost: '10.0.0.5', inputBase: 4 }
    const { io, problems } = deriveClientIo(parts, settings)
    expect(io).toMatchObject({ protocol: 'modbus-tcp-client', host: '10.0.0.5', port: 502, base: { input: 4, output: 0 } })
    expect(io.points).toEqual([{ tag: '%IX8.1', area: 'holdingRegister', register: 0, bit: 1, words: 1 }])
    expect(problems).toEqual([expect.stringMatching(/%IX0.0 is below the server device's first register \(%IW4\)/)])
    expect(plannedLink(parts, settings).points).toEqual(['%IX8.1  holding register 0 bit 1'])
    expect(plannedLink(parts, DEFAULT_EXTERNAL_PLC).points).toEqual(['%IX0.0  discrete input 0', '%IX8.1  discrete input 65'])
  })
})

describe('Watch only', () => {
  const EYE: PartPackage = {
    format: PACKAGE_FORMAT,
    id: 't.eye',
    name: 't.eye',
    params: { tag: { type: 'tag', dir: 'out', stType: 'BOOL', default: '' }, run: { type: 'tag', dir: 'in', stType: 'BOOL', default: '' } },
    behavior: 'definePart({step(){}})',
    geometry: { kind: 'rig', links: [{ name: 'deck', shape: { kind: 'box', size: [1, 0.1, 1] }, offset: [0, -0.05, 0], conveys: true }], joints: [], bounds: { length: 1, width: 1, top: 0.05, bottom: -0.1 } },
  }
  afterEach(() => clearPackages())
  const parts = (tag: string, run: string) => [{ id: 'e', type: 'part', packageId: 't.eye', position: [0, 0, 0], rotationY: 0, params: { tag, run } }] as unknown as PartInstance[]

  it('reads every tag from the PLC, the ones parts write included, and writes none', () => {
    registerPackage(EYE)
    const opcua = { ...DEFAULT_EXTERNAL_PLC, mode: 'opcua' as const }
    expect(plannedLink(parts('MAIN.Eye', 'MAIN.Run'), opcua).points).toEqual(['MAIN.Eye  written to the PLC  BOOL', 'MAIN.Run  read from the PLC  BOOL'])
    expect(plannedLink(parts('MAIN.Eye', 'MAIN.Run'), { ...opcua, watch: true }).points).toEqual(['MAIN.Eye  read from the PLC  BOOL', 'MAIN.Run  read from the PLC  BOOL'])
    const s7 = { ...DEFAULT_EXTERNAL_PLC, mode: 's7' as const, watch: true }
    const { io } = deriveS7Io(parts('%IX0.0', '%QX0.0'), s7)
    expect(io.points.map((p) => p.dir)).toEqual(['toPlc', 'fromPlc'])
    expect(watchedPoints(io.points).map((p) => [p.tag, p.dir])).toEqual([
      ['%IX0.0', 'fromPlc'],
      ['%QX0.0', 'fromPlc'],
    ])
  })

  it('is refused over Modbus, which cannot read what the simulator would write, and says so', () => {
    registerPackage(EYE)
    for (const mode of ['serve', 'poll'] as const) {
      const planned = plannedLink(parts('%IX0.0', '%QX0.0'), { ...DEFAULT_EXTERNAL_PLC, mode, watch: true })
      expect(planned.points).toEqual([])
      expect(planned.problems).toEqual([expect.stringMatching(/Watch only does not work over Modbus/)])
    }
    expect(watchRefusal({ mode: 'serve', watch: false })).toBeNull()
  })
})

describe("reading a PLC's tags while stopped", () => {
  const opcHost = (over: Partial<OpcUaHost> = {}): OpcUaHost & { closed: number } => {
    const h = {
      closed: 0,
      connect: async () => ({ error: '' }),
      browse: async () => ({ error: '', variables: [{ path: ['PLC1', 'MAIN', 'Eye'], nodeId: 'e' }], truncated: false }),
      describe: async () => ({ error: '', nodes: [] }),
      exchange: async () => ({ error: '' }),
      close: async () => {
        h.closed++
      },
      onClosed: () => () => {},
      ...over,
    }
    return h
  }

  const adsHost = (over: Partial<AdsHost> = {}): AdsHost & { calls: string[] } => {
    const calls: string[] = []
    return {
      calls,
      open: async (o) => (calls.push(`open ${o.netId}:${o.port}`), { error: '', localNetId: '10.0.0.5.1.1' }),
      bind: async () => ({ error: '' }),
      exchange: async () => ({ error: '' }),
      symbols: async () => (calls.push('symbols'), { error: '', code: 0, symbols: [{ name: 'MAIN.Extend', adsType: 33, size: 1, typeName: 'BOOL' }, { name: 'MAIN.tCycle', adsType: 65, size: 32, typeName: 'TON' }] }),
      close: async () => void calls.push('close'),
      ...over,
    }
  }

  const eipHost = (over: Partial<EipHost> = {}): EipHost & { calls: string[] } => {
    const calls: string[] = []
    return {
      calls,
      open: async (o) => (calls.push(`open ${o.gateway} ${o.path}`), { error: '' }),
      bind: async () => ({ error: '' }),
      exchange: async () => ({ error: '' }),
      tags: async () => (calls.push('tags'), { error: '', status: 'ok', tags: [{ name: 'Program:MainProgram.Eye', type: 0xc1 }, { name: 'Recipe', type: 0x8f21 }, { name: 'Speed', type: 0xca }] }),
      close: async () => void calls.push('close'),
      ...over,
    }
  }

  it('OPC UA: closes only when still idle, and reports connection or discovery failures', async () => {
    const h = opcHost()
    const list = await readOpcUaTagList(h, 'opc.tcp://plc:4840', [], () => true)
    expect(list).toMatchObject({ state: 'ready', names: ['Eye'], truncated: false })
    expect(h.closed).toBe(1)

    const taken = opcHost()
    await readOpcUaTagList(taken, 'opc.tcp://plc:4840', [], () => false)
    expect(taken.closed).toBe(0)

    expect(await readOpcUaTagList(opcHost({ connect: async () => ({ error: 'refused' }) }), 'opc.tcp://plc:4840', [], () => true)).toMatchObject({ state: 'failed', error: 'refused' })
    const lds = await readOpcUaTagList(opcHost({ connect: async () => ({ error: '', discovery: [] }) }), 'opc.tcp://pc:4840', [], () => true)
    expect(lds.error).toMatch(/discovery server/)
  })

  it('ADS: lists symbols, leaves an active run open, and names this PC on a missing route', async () => {
    const h = adsHost()
    const list = await readAdsTagList(h, '5.1.2.3.1.1', 851, () => true)
    expect(list).toMatchObject({ protocol: 'ads', state: 'ready', names: ['MAIN.Extend'], endpoint: '5.1.2.3.1.1, AMS port 851' })
    expect(h.calls).toEqual(['open 5.1.2.3.1.1:851', 'symbols', 'close'])

    const taken = adsHost()
    await readAdsTagList(taken, '', 851, () => false)
    expect(taken.calls).not.toContain('close')

    expect(await readAdsTagList(adsHost({ open: async () => ({ error: 'no router' }) }), '', 851, () => true)).toMatchObject({ state: 'failed', error: 'no router' })
    const route = await readAdsTagList(adsHost({ symbols: async () => ({ error: '', code: 0x7 }) }), '5.1.2.3.1.1', 851, () => true)
    expect(route.error).toContain('10.0.0.5.1.1')
    const old = adsHost()
    delete old.symbols
    expect(await readAdsTagList(old, '', 851, () => true)).toMatchObject({ state: 'failed' })
    expect(old.calls).toEqual([])
  })

  it('EtherNet/IP: lists controller and program tags, leaves an active run open, and reports failures', async () => {
    const h = eipHost()
    const list = await readEipTagList(h, { gateway: '10.0.0.5', path: '1,0', family: 'logix' }, () => true)
    expect(list).toMatchObject({ protocol: 'eip', state: 'ready', names: ['Program:MainProgram.Eye', 'Speed'], endpoint: '10.0.0.5 (path 1,0)' })
    expect(h.calls).toEqual(['open 10.0.0.5 1,0', 'tags', 'close'])

    const taken = eipHost()
    await readEipTagList(taken, { gateway: '10.0.0.5', path: '', family: 'logix' }, () => false)
    expect(taken.calls).not.toContain('close')

    expect(await readEipTagList(eipHost({ open: async () => ({ error: 'no libplctag' }) }), { gateway: '10.0.0.5', path: '1,0', family: 'logix' }, () => true)).toMatchObject({ state: 'failed', error: 'no libplctag' })
    const unsupported = await readEipTagList(eipHost({ tags: async () => ({ error: '', status: 'PLCTAG_ERR_UNSUPPORTED' }) }), { gateway: '10.0.0.5', path: '1,0', family: 'logix' }, () => true)
    expect(unsupported.error).toMatch(/does not list its tags/)
    const old = eipHost()
    delete old.tags
    expect(await readEipTagList(old, { gateway: '10.0.0.5', path: '1,0', family: 'logix' }, () => true)).toMatchObject({ state: 'failed' })
    expect(old.calls).toEqual([])
  })

  it('serializes concurrent variable browse reads on BROWSE_LINK past every controller link', async () => {
    expect(BROWSE_LINK).toBe(MAX_SCENE_PLCS)
    const calls: string[] = []
    const host = {
      adsHost: {
        open: async (o: { netId: string; port: number; link?: number }) => (calls.push(`open ${o.netId}:${o.port} link ${o.link}`), { error: '' }),
        bind: async () => ({ error: '' }),
        exchange: async () => ({ error: '' }),
        symbols: async (o?: { link?: number }) => (calls.push(`symbols link ${o?.link}`), { error: '', code: 0, symbols: [] }),
        close: async (o?: { link?: number }) => void calls.push(`close link ${o?.link}`),
      },
      eipHost: null,
      opcUaHost: null,
    }
    await Promise.all([
      readPlcVariables(host, { kind: 'ads', netId: 'a', port: 851 }),
      readPlcVariables(host, { kind: 'ads', netId: 'b', port: 852 }),
    ])
    expect(calls.map((c) => c.split(' ')[0])).toEqual(['open', 'symbols', 'close', 'open', 'symbols', 'close'])
    expect(calls[0]).toBe(`open a:851 link ${BROWSE_LINK}`)
  })
})
