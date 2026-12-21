// One process image per virtual PLC. Field signals and incoming network signals
// are latched together so every scan in a physics step sees the same peers.
import type { ControllerLink } from '../core/controller'
import { signalInstance } from '../core/signalModule'
import { MACHINE_PLC_ACTIONS, MAX_MACHINE_DELAY_MS, type MachinePlcAction } from '../core/machinePlc'
import { SignalImage, type SignalReader } from '../core/signalImage'
import type { LocalPlcLink, TagValue, WiredBindings } from '../plc'
import type { MachinePlcStatus, PlcHost } from './plcHost'
import { componentSnapshot } from '../core/replayState'

type Tags = Record<string, TagValue>

export type NetworkLink = ControllerLink & { delayMs?: number }

export class VirtualPlc {
  #network!: Network
  #slot = -1

  attach(network: Network, slot: number) {
    this.#network = network
    this.#slot = slot
  }

  get slot() { return this.#slot }
  get state() { return states[this.#network.net_status(this.#slot) & 3]! }
  get connected() { return !(this.#network.net_status(this.#slot) & 4) }
  fault?: string
  output: Tags = {}
  forces?: Readonly<Tags>
  readonly received = new Map<string, TagValue>()
  #inputs: SignalImage
  #source?: SignalReader
  #slots?: Int32Array
  #off: Tags

  constructor(readonly name: string, readonly host: PlcHost,
    private readonly build: (wired?: WiredBindings) => LocalPlcLink, private wired?: WiredBindings) {
    this.#inputs = new SignalImage(host.inputNames)
    this.#off = this.#offImage()
  }

  #offImage(): Tags {
    return Object.fromEntries(this.host.outputNames.map(k => [k, this.host.offlineValue(k)]))
  }

  fresh(wired: WiredBindings | undefined): VirtualPlc {
    return new VirtualPlc(this.name, this.host, this.build, wired)
  }

  rebind(wired: WiredBindings) {
    this.wired = wired
    this.#inputs = new SignalImage(this.host.inputNames)
    this.#source = undefined
    this.#off = this.#offImage()
    if (this.state !== 'running') this.output = this.#off
  }

  capture() {
    const { fault, output, forces } = this
    const saved = { ...output }
    return (target: VirtualPlc) => {
      target.fault = fault
      target.output = { ...saved }
      target.forces = forces && { ...forces }
    }
  }

  status(scans: number): MachinePlcStatus {
    const { name, state, connected, fault } = this
    return { name, state, connected, scans, ...(fault && { fault }) }
  }

  fail(message: string) {
    this.fault = message
    this.#network.net_fault(this.#slot)
    this.output = this.#off
  }

  control(action: MachinePlcAction) {
    if (action === 'restart') {
      this.host.restartMachine(this.build, this.wired)
      if (this.forces) this.host.setForces(this.forces)
      this.fault = undefined
    }
    this.#network.net_action(this.#slot, MACHINE_PLC_ACTIONS.indexOf(action))
    if (action === 'stop' || action === 'restart') this.output = this.#off
  }

  /** Bind field inputs once per device layout. Never copy the whole line for a machine. */
  sample(source: SignalReader | undefined, writes: () => Tags): SignalImage {
    const image = this.#inputs
    if (this.#source !== source) {
      this.#source = source
      this.#slots = source?.bind(image.names)
    }
    const table = source ? undefined : writes()
    for (let i = 0; i < image.names.length; i++) {
      const name = image.names[i]!
      const value = this.received.get(name) ?? (source ? source.read(this.#slots![i]!) : table![name])
      if (!Object.is(value, image.read(i))) image.write(i, value)
    }
    return image
  }
}

const states = ['running', 'stopped', 'faulted'] as const
interface Network {
  net_init(count: number): void
  net_link(source: number, target: number, delay: number, kind: number): void
  net_status(peer: number): number
  net_action(peer: number, action: number): void
  net_fault(peer: number): void
  net_sample(index: number, kind: number, value: number): void
  net_advance(dt: number): void
  net_kind(index: number): number
  net_value(index: number): number
}

interface WasmNetwork extends Network {
  memory: WebAssembly.Memory
  net_text(length: number): number
  net_string(index: number): number
  net_capture(): number
  net_image(words: number): number
  net_restore(): number
}

const kind = (value: TagValue | undefined) => value === undefined ? 0 :
  typeof value === 'boolean' ? 1 : typeof value === 'number' ? 2 : 3

/** One instance per group. The host resolves qualified tag names once. */
export class MachineNetwork {
  readonly #net: WasmNetwork
  readonly layout: string
  readonly #channels: { source: VirtualPlc; target: VirtualPlc; link: NetworkLink }[]

  constructor(machines: VirtualPlc[], links: readonly NetworkLink[], owner: (tag: string) => VirtualPlc | undefined) {
    this.#net = signalInstance() as WasmNetwork
    this.#net.net_init(machines.length)
    machines.forEach((machine, i) => machine.attach(this.#net, i))
    this.#channels = links.map(link => {
      const source = owner(link.from), target = owner(link.to)
      if (!source || !target || source === target || !source.host.outputNames.includes(link.from) || !target.host.inputNames.includes(link.to)) {
        throw new Error(`Invalid PLC network link "${link.from}" to "${link.to}".`)
      }
      if (target.received.has(link.to)) throw new Error(`More than one PLC link drives "${link.to}".`)
      if (link.delayMs !== undefined && (!Number.isInteger(link.delayMs) || link.delayMs < 0 || link.delayMs > MAX_MACHINE_DELAY_MS)) {
        throw new Error('Invalid PLC network delay.')
      }
      const zero = target.host.offlineValue(link.to)
      this.#net.net_link(source.slot, target.slot, link.delayMs ?? 0, kind(zero))
      target.received.set(link.to, zero)
      return { source, target, link }
    })
    this.layout = componentSnapshot([machines.map(m => m.name), this.#channels.map(({ source, target, link }) =>
      [source.slot, link.from, target.slot, link.to, link.delayMs ?? 0, kind(target.received.get(link.to))])])
  }

  advance(stepSec: number) {
    const net = this.#net
    for (let i = 0; i < this.#channels.length; i++) {
      const { source, link } = this.#channels[i]!
      const value = source.output[link.from]
      if (typeof value === 'string') {
        const ptr = net.net_text(value.length)
        const chars = new Uint16Array(net.memory.buffer, ptr, value.length)
        for (let j = 0; j < value.length; j++) chars[j] = value.charCodeAt(j)
        net.net_sample(i, 3, 0)
      } else net.net_sample(i, kind(value), Number(value))
    }
    net.net_advance(stepSec)
    this.#receive()
  }

  #receive() {
    const net = this.#net
    for (let i = 0; i < this.#channels.length; i++) {
      const { target, link } = this.#channels[i]!
      const type = net.net_kind(i), value = net.net_value(i)
      if (type === 3) {
        const chars = new Uint16Array(net.memory.buffer, net.net_string(i), value)
        let text = ''
        for (let j = 0; j < value; j += 4096) text += String.fromCharCode(...chars.subarray(j, j + 4096))
        target.received.set(link.to, text)
      } else target.received.set(link.to, type === 1 ? !!value : value)
    }
  }

  #image(net: WasmNetwork, words: number) {
    const ptr = net.net_image(words)
    return new Uint8Array(net.memory.buffer, ptr, words * 8)
  }

  capture() {
    const net = this.#net
    return this.#image(net, net.net_capture()).slice()
  }

  restore(bytes: Uint8Array) {
    const net = this.#net
    this.#image(net, bytes.length / 8).set(bytes)
    if (!net.net_restore()) throw Error('Invalid PLC network checkpoint')
    this.#receive()
  }
}
