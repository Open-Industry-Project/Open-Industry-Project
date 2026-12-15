import { createHash } from 'node:crypto'
import { resolvePartParams } from '../../src/core/parts/partScript'
import type { BehaviorRecord } from '../../src/sim/worldTypes'
import type { BehaviorInput, BehaviorOutput, PartTags } from '../../src/sim/embeddedBehavior'
import { belt, eye } from './kernels'

// Local project copies can differ from today's catalog. Only reviewed sources
// with the simple drive or diffuse-eye contract participate in this experiment.
const known = new Map([
  ['532796d83221612cc097b7dcdbfbbab64ec128876ed424467a90a62f398d95d3', 'drive'],
  ['7a7baedcefbbe8d73784fe1e7a0a1f063558da44eea600bda8cdcfe9335afec2', 'drive'],
  ['5d254ac54289b30362f0a3490cbd6e6f76bc8a2120edc18f8c5f22ac161340d0', 'eye'],
  ['a3b1a0ef560fe7b567ea883eeea5bcc0772a608746975331854c3922caac8b69', 'legacy-eye'],
  ['38d82de8ee993bf128f99fee1cea25ab73f6744287728cc1edd391625b19e796', 'drive'],
  ['08eb4a9f5f33d2f060e8059057ecd3aae3bfc84b0ba649676a6e6d32f760cc34', 'drive'],
  ['7456bd7de27550029253cf09752e09b91f518a8c6d9cc0a85105589972825d98', 'drive'],
  ['54c817e34bc46bfd62eece1fed935717379e267cd6d0c7c6034815e7fd50660b', 'eye'],
  ['e04013a27cb7d679261311b7de6595dbde106f2fa17337f36e8d4d6872fa2340', 'eye'],
])

interface Drive {
  leader: number
  time?: number
  output?: BehaviorOutput
  keys?: readonly string[]
}
interface Eye {
  link: string
  tag: string
  limit: number
  inverted: boolean
  reactive: boolean
}

function refresh(tags: PartTags, input: BehaviorInput, keys: readonly string[]) {
  tags.begin()
  tags.prev = tags.cur
  tags.cur = input.tags!
  tags.driven = input.driven!
  for (const key of keys) tags.track(key)
}

export class ReactiveBatch {
  private readonly groups = new Map<string, Drive>()
  private readonly driveKeys = new Map<number, string>()
  private readonly drives = new Map<number, Drive>()
  private readonly eyes = new Map<number, Eye>()
  private readonly pending: BehaviorRecord[] = []
  private readonly sources = new Map<string, string>()
  private readonly present: Uint8Array
  readonly stats = { drives: 0, eyes: 0, driveCalls: 0, driveGroups: 0, eyeCalls: 0, eyeGroups: 0 }

  constructor(capacity: number) {
    this.present = new Uint8Array(capacity)
  }

  attach(handle: number, source: string, params: string, meta: (handle: number) => string) {
    if (source === belt) {
      this.driveKeys.set(handle, 'fixture')
    } else if (source === eye) {
      this.eyes.set(handle, { link: 'beam', tag: 'Clear', limit: Infinity, inverted: true, reactive: true })
    } else {
      let digest = this.sources.get(source)
      if (!digest) {
        digest = createHash('sha256').update(source.replaceAll('\r', '').trim()).digest('hex')
        this.sources.set(source, digest)
      }
      const kind = known.get(digest)
      if (!kind) return
      const p = resolvePartParams(JSON.parse(meta(handle)), JSON.parse(params))
      if (kind === 'drive') {
        if (p.pulseTag || p.encoderTag || p.velocityTag || p.runningTag || p.speedTag || p.fpmUnits || p.skew) return
        this.driveKeys.set(handle, JSON.stringify([digest, p.runTag, p.speed, p.accelTime, p.decelTime, p.speedAt30]))
      } else {
        if (kind === 'legacy-eye' && !p.enableComms) return
        if (p.mark || typeof p.tag !== 'string' || !/^[a-zA-Z_]\w*$/.test(p.tag)) return
        this.eyes.set(handle, { link: 'lens', tag: p.tag, limit: Number(p.maxRange),
          inverted: !!p.normallyClosed, reactive: source.includes('  react(ctx) {') })
      }
    }
    this.stats.drives = this.driveKeys.size
    this.stats.eyes = this.eyes.size
  }

  step(handle: number, input: BehaviorInput, dt: number, runtime: typeof import('../../src/sim/embeddedBehavior')) {
    const key = this.driveKeys.get(handle)
    if (key !== undefined) {
      // Fixed geometry, identical controller inputs and initial state. The
      // leader owns the ramp even when a different member wakes first.
      let group = this.drives.get(handle)
      if (!group) {
        const id = key + ':' + input.forward!.join(',')
        group = this.groups.get(id) ?? { leader: handle }
        this.groups.set(id, group)
        this.drives.set(handle, group)
      }
      this.stats.driveCalls++
      if (group.time !== input.simTime) {
        const out = runtime.stepDirect(group.leader, input, dt)
        if (!out) throw new Error(runtime.error())
        group.output = out
        group.time = input.simTime
        group.keys = runtime.partTags(group.leader)!.watchedKeys()
        if (!group.keys) throw new Error('Drive requires the full tag table')
        this.stats.driveGroups++
      }
      if (handle !== group.leader) refresh(runtime.partTags(handle)!, input, group.keys!)
      return group.output!
    }
    const spec = this.eyes.get(handle)
    if (!spec || input.driven?.[spec.tag] !== undefined) return runtime.stepDirect(handle, input, dt)
    const beam = input.beams![spec.link]!
    refresh(runtime.partTags(handle)!, input, [])
    this.present[this.pending.length] = +(beam.hit && beam.distance <= spec.limit)
    return { tags: {}, joints: {}, grips: {}, lamps: {}, values: {}, displays: {}, subPoses: {},
      spawns: [], despawns: [], idle: spec.reactive ? true : undefined } satisfies BehaviorOutput
  }

  queue(b: BehaviorRecord, driven: NonNullable<BehaviorInput['driven']>) {
    const spec = this.eyes.get(b.handle)
    if (!spec || driven[spec.tag] !== undefined) return false
    this.pending.push(b)
    return true
  }

  flush(write: (b: BehaviorRecord, tags: BehaviorOutput['tags']) => void) {
    if (!this.pending.length) return
    this.stats.eyeGroups++
    this.stats.eyeCalls += this.pending.length
    for (let i = 0; i < this.pending.length; i++) {
      const b = this.pending[i]!
      const spec = this.eyes.get(b.handle)!
      const hit = !!this.present[i]
      if (spec.link === 'lens') b.lamps!.led = hit
      write(b, { [spec.tag]: hit !== spec.inverted })
    }
    this.pending.length = 0
  }
}
