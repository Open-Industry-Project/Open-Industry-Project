import type { SignalValue } from '../core/signalImage'
import type { ProjectSpec } from './beltProject'
import type { beltSignals } from './beltSignals'
import type { beltDrives } from './beltDrives'

type Reading = { hit: boolean; distance: number }
type Eye = ProjectSpec['eyes'][number]
type Tags = Record<string, SignalValue>
type Curtain = {
  op: NonNullable<Eye['curtain']>
  rows: BeltRay[]
  nearest: BeltRay
  dirty: boolean
  lamps?: Record<string, boolean>
}

export interface BeltRay {
  partId: string
  slot: number
  tags: Tags
  beamHits: Record<string, Reading>
  beamBoxes: Record<string, { readonly id: number } | undefined>
  reading: Reading
  feed: number
  eye: Eye
  curtain?: Curtain
}

export type RayState = Reading & { target: number; feed: number; tags: Tags; muting?: boolean }

/** Rust casts every ray independently. A curtain also reports the
 * nearest ray under its link name, in the same order as the rig. */
export function beltSensors(eyes: readonly Eye[], signals: ReturnType<typeof beltSignals>, drives: ReturnType<typeof beltDrives>) {
  const beams = new Map<string, BeltRay>()
  const groups: BeltRay[] = []
  const changed: BeltRay[] = []
  const readings = eyes.map((eye): BeltRay => {
    const { id, beam, curtain } = eye
    const reading = { hit: false, distance: eye.range }
    const head = beams.get(id)
    const row: BeltRay = { partId: id, slot: signals.image.slot(eye.tag), tags: Object.create(null),
      beamHits: { [beam]: reading }, beamBoxes: head?.beamBoxes ?? Object.create(null), reading, feed: -1, eye }
    if (!head) beams.set(id, row)
    if (curtain) {
      if (head) {
        row.curtain = head.curtain!
        head.beamHits[beam] = reading
      } else {
        row.curtain = { op: curtain, rows: [], nearest: row, dirty: true }
        row.beamHits[curtain.beam] = reading
        groups.push(row)
      }
      row.curtain.rows.push(row)
    }
    return row
  })

  function combine(head: BeltRay, muting: boolean) {
    const bank = head.curtain!
    const { op } = bank
    if (bank.dirty) {
      let nearest = head
      for (const row of bank.rows) {
        if (row.reading.hit && (!nearest.reading.hit || row.reading.distance < nearest.reading.distance)) nearest = row
      }
      bank.nearest = nearest
      head.beamHits[op.beam] = nearest.reading
      head.beamBoxes[op.beam] = head.beamBoxes[nearest.eye.beam]
      bank.dirty = false
    }
    const clear = !bank.nearest.reading.hit
    if (bank.lamps?.[op.clearLamp] !== clear || bank.lamps[op.mutingLamp] !== muting) {
      bank.lamps = { [op.clearLamp]: clear, [op.stopLamp]: !clear, [op.mutingLamp]: muting }
    }
    return clear
  }

  function curtains() {
    for (const head of groups) {
      const bank = head.curtain!, { muting, mutingLamp, tag } = bank.op
      const lamp = !!muting && drives.high(muting)
      if (!bank.dirty && bank.lamps?.[mutingLamp] === lamp) continue
      const clear = combine(head, lamp)
      changed.push(head)
      if (tag && head.tags[tag] !== clear) {
        head.tags = { [tag]: clear }
        signals.write(head.slot, clear)
      }
    }
  }

  function point(part: string, link: string, d: number): [number, number, number] | undefined {
    const head = beams.get(part)
    const bank = head?.curtain
    const row = bank ? link === bank.op.beam ? bank.nearest : bank.rows.find(r => r.eye.beam === link) : head
    if (!row) return
    const e = row.eye
    return [e.x + d * e.dx, e.y + d * e.dy, e.z + d * e.dz]
  }

  function capture(): RayState[] {
    return readings.map(({ reading, beamBoxes, eye, feed, tags, curtain }) => ({
      ...reading, target: beamBoxes[eye.beam]?.id ?? -1, feed, tags, muting: curtain?.lamps?.[curtain.op.mutingLamp],
    }))
  }

  function restore(saved: RayState[]) {
    for (let i = 0; i < readings.length; i++) {
      const row = readings[i]!, state = saved[i]!
      if (state.hit) row.beamBoxes[row.eye.beam] = { id: state.target }
      row.feed = state.feed
      row.reading.hit = state.hit
      row.reading.distance = state.distance
      row.tags = state.tags
      if (row.curtain && row.curtain.rows.at(-1) === row && state.muting !== undefined) {
        combine(row.curtain.rows[0]!, state.muting)
      }
    }
  }

  return { readings, beams, changed, curtains, point, capture, restore }
}
