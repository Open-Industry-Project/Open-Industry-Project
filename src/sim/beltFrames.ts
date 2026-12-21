import type { BoxFrame, FrameBeamHit } from '../core/frame'
import type { beltDrives } from './beltDrives'
import type { BeltControls } from './beltControls'
import type { BeltRay } from './beltSensors'
import type { beltCargo } from './beltCargo'
import type { ProjectSpec } from './beltProject'
import type { beltOutputs, beltSignals } from './beltSignals'
import type { FrameWireEncoder } from './frameWire'
import { lineDisplays, sinkCycle, sinkDisplay, sinkReadout } from './sinkReadout'

type Field = 'tags' | 'beamHits' | 'lamps' | 'conveyorSpeeds' | 'conveyorMotion' | 'values' | 'displays' | 'joints' | 'subPoses'
type Row<K extends Field> = NonNullable<BoxFrame[K]>[string]
function beamHit(row: BeltRay, sources: ReturnType<typeof beltCargo>['sources']): FrameBeamHit {
  const color = row.reading.hit ? sources[row.feed]!.color : undefined
  return { ...row.reading, color: color ? [...color] : [0, 0, 0] }
}

/** A worker sends patches. A full frame can outlive the next sample, so
 * replace any table it still references on the first edit to that table. */
class Table<K extends Field> {
  rows: Record<string, Row<K>> = Object.create(null)
  private readonly keys: string[] = []
  private retained = false
  private sending = false
  private patch?: Record<string, Row<K>>

  write(key: string, value: Row<K>) {
    if (this.rows[key] === value) return
    if (this.retained) {
      const next: Record<string, Row<K>> = Object.create(null)
      for (const id of this.keys) next[id] = this.rows[id]!
      this.rows = next
      this.retained = false
    }
    if (this.rows[key] === undefined) this.keys.push(key)
    this.rows[key] = value
    if (this.sending) (this.patch ??= Object.create(null))[key] = value
  }

  take() {
    this.sending = true
    const changes = this.patch
    this.patch = undefined
    return changes
  }

  read(retain: boolean) {
    this.retained ||= retain
    return this.rows
  }
}

/** Keep unchanged output rows by identity. A project test reading only
 * named signals or cargo never has to build the editor records. */
export function beltFrames(spec: ProjectSpec, outputs: ReturnType<typeof beltOutputs>,
  { image, changed }: ReturnType<typeof beltSignals>,
  eyes: BeltRay[], drives: ReturnType<typeof beltDrives>, cargo: ReturnType<typeof beltCargo>, controls?: BeltControls) {
  const { stops } = drives
  const joints = new Table<'joints'>(), subPoses = new Table<'subPoses'>()
  let controlRevision = -1
  let stopRevision = -1
  const beams = new Table<'beamHits'>(), lamps = new Table<'lamps'>(), tags = new Table<'tags'>()
  const conveyors = new Table<'conveyorSpeeds'>(), motion = new Table<'conveyorMotion'>()
  const values = new Table<'values'>(), displays = new Table<'displays'>()
  let sample = -1, drivesChanged = true, layoutChanged = true
  const dirty = new Set<BeltRay>()
  let retainedAt = -1, retained: BoxFrame['displays']
  let cursor = {}

  function advance(readings: readonly BeltRay[], moved: boolean, layout: boolean) {
    if (sample < 0) return
    drivesChanged ||= moved
    layoutChanged ||= layout
    for (const row of readings) dirty.add(row)
  }

  function read(elapsed: number, retain = true) {
    for (const i of changed) {
      const name = outputs.names[i]!, id = outputs.parts[i]!, next = image.read(i)
      if (next === undefined || Object.is(tags.rows[id]?.[name], next)) continue
      tags.write(id, { ...tags.rows[id], [name]: next })
    }
    changed.clear()

    for (const row of sample < 0 ? eyes : dirty) {
      const { eye, reading, curtain } = row
      const id = eye.id
      if (curtain) {
        const hits: Record<string, FrameBeamHit> = {}
        for (const ray of curtain.rows) hits[ray.eye.beam] = beamHit(ray, cargo.sources)
        hits[curtain.op.beam] = hits[curtain.nearest.eye.beam]!
        beams.write(id, hits)
        if (curtain.lamps) lamps.write(id, curtain.lamps)
        continue
      }
      beams.write(id, { [eye.beam]: beamHit(row, cargo.sources) })
      if (eye.lamp && lamps.rows[id]?.[eye.lamp] !== reading.hit)
        lamps.write(id, { [eye.lamp]: reading.hit })
    }
    dirty.clear()

    if (drivesChanged) {
      for (let i = 0; i < spec.belts.length; i++) {
        const { id } = spec.belts[i]!
        const speed = drives.speeds[i]!
        conveyors.write(id, speed)
        const edge = drives.motion[i]
        if (edge) motion.write(id, edge)
        if (elapsed) values.write(id, drives.readout(i, values.rows[id] ?? {}))
      }
      drivesChanged = !elapsed
    }
    if (elapsed && controls && controlRevision !== controls.revision) {
      for (const { id, rig, values: reported, lamps: lit } of controls.byId.values()) {
        const poses = rig.applied!.subPoses
        if (poses && Object.keys(poses).length && subPoses.rows[id] !== poses) subPoses.write(id, poses)
        if (lit && lamps.rows[id] !== lit) lamps.write(id, lit)
        if (reported && values.rows[id] !== reported) values.write(id, reported)
      }
      controlRevision = controls.revision
    }
    if (elapsed && stopRevision !== stops.revision) {
      for (const { id, rig, op, active } of stops.rows) {
        const current = rig.applied!.joints
        if (joints.rows[id]?.[op.joint] !== current[op.joint]) joints.write(id, current)
        if (op.hand && values.rows[id]?.[op.hand] !== active) values.write(id, { [op.hand]: active })
      }
      stopRevision = stops.revision
    }
    if (elapsed && layoutChanged) {
      for (let i = 0; i < spec.spawners.length; i++) {
        const id = spec.spawners[i]!.id, spawned = cargo.feeds[i]!.spawned
        if (displays.rows[id]?.spawned !== spawned) displays.write(id, { spawned })
      }
      for (let i = 0; i < spec.sinks.length; i++) {
        const id = spec.sinks[i]!.id, outlet = cargo.outlets[i]!
        if (displays.rows[id]?.count === outlet.count) continue
        const reading = sinkReadout(outlet, elapsed)
        displays.write(id, reading.count
          ? { count: reading.count, cycle: reading.cycle, seconds: sinkCycle(reading.count, reading.cycle) }
          : sinkDisplay(reading))
      }
      layoutChanged = false
    }
    if (retain && spec.sinks.length && elapsed && retainedAt !== elapsed) {
      retained = lineDisplays(displays.rows, elapsed)
      retainedAt = elapsed
    }
    sample = elapsed
    return { ...(controls && { subPoses: subPoses.read(retain) }), ...(spec.stops && { joints: joints.read(retain) }), tags: tags.read(retain), beamHits: beams.read(retain), lamps: lamps.read(retain),
      conveyorSpeeds: conveyors.read(retain), conveyorMotion: motion.read(retain), values: values.read(retain), displays: retain && retained ? retained : displays.read(retain) }
  }

  function publish(elapsed: number, encoder: FrameWireEncoder) {
    const rows = read(elapsed, false)
    const from = cursor
    cursor = {}
    const message = encoder.encodeFixed(rows, {
      tags: tags.take(), beamHits: beams.take(), lamps: lamps.take(), displays: displays.take(),
      joints: joints.take(), subPoses: subPoses.take(), values: values.take(),
      conveyorSpeeds: conveyors.take(), conveyorMotion: motion.take(),
    }, from, cursor)
    if (elapsed && spec.sinks.length) message.outletTime = elapsed
    return message
  }

  return { advance, read, publish }
}
