import { TagLog, type TagBatch } from './tagLog'
import { componentPorts } from '../core/parts/componentDefinition'
import { SignalImage, type SignalValue } from '../core/signalImage'
import type { ProjectSpec } from './beltProject'

type Tags = Record<string, SignalValue>
const encoder = new TextEncoder()

export function beltOutputs(spec: ProjectSpec) {
  const writers = new Map<string, string>()
  function writer(tag: string | undefined, id: string) {
    if (!tag) return
    if (writers.has(tag)) throw Error('Conflicting writes to ' + tag + ' from ' + writers.get(tag) + ' and ' + id)
    writers.set(tag, id)
  }
  for (const { drive, id } of spec.belts) for (const tag of componentPorts(drive).outputs) writer(tag, id)
  for (const { op, id } of spec.sinks) for (const tag of componentPorts(op).outputs) writer(tag, id)
  if (spec.controls) for (const { output, part } of spec.controls) writer(output, part.id)
  for (const feed of spec.spawners) writer(feed.countTag, feed.id)
  for (const eye of spec.eyes) writer(eye.tag, eye.id)
  return { names: [...writers.keys()], parts: [...writers.values()] }
}

// The drive, counter and outlet helpers write named fields. Only visit
// the fields they wrote this step. Eyes already have fixed slot numbers.
export function beltSignals({ names, parts }: ReturnType<typeof beltOutputs>, log = new TagLog()) {
  const image = new SignalImage(names)
  let pending: Tags | undefined
  let snapshot: Tags = Object.create(null)
  let revision = 0
  let encoded: Uint8Array | undefined

  const changed = new Set<number>()

  function recordTagChanges(on: boolean, send?: TagBatch) {
    log.record(on, send)
    if (!on) return
    for (let slot = 0; slot < names.length; slot++) {
      const value = image.read(slot)
      if (value !== undefined) log.part(parts[slot]!, names[slot]!, value)
    }
  }

  function write(slot: number, value: SignalValue) {
    image.write(slot, value)
    changed.add(slot)
    if (log.active) log.part(parts[slot]!, names[slot]!, value)
  }

  function writable(): Tags {
    return pending ??= Object.create(null)
  }

  function publish() {
    if (!pending) return
    for (const name in pending) {
      const slot = image.slot(name)
      if (slot < 0) throw Error('Unknown belt output ' + name)
      const value = pending[name]!
      if (!Object.is(image.read(slot), value)) write(slot, value)
    }
    pending = undefined
  }

  function tags() {
    if (revision === image.revision) return snapshot
    snapshot = Object.create(null)
    encoded = undefined
    for (let i = 0; i < names.length; i++) {
      const value = image.read(i)
      if (value !== undefined) snapshot[names[i]!] = value
    }
    revision = image.revision
    return snapshot
  }

  function stateBytes() {
    const values = tags()
    return encoded ??= encoder.encode(JSON.stringify(values))
  }

  return { image, write, writable, publish, tags, stateBytes, changed, recordTagChanges,
    beginTick: log.beginTick.bind(log), drainTagChanges: log.drain.bind(log) }
}
