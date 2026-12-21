import { geometry } from '../core/cargoGeometry'
import type { BoxFrame } from '../core/frame'
import type { ComponentOp } from '../core/parts/componentProgram'
import type { SignalValue } from '../core/signalImage'

export type SinkOp = Extract<ComponentOp, { kind: 'despawner' }>

/** The rate includes the current step. The cycle clock stops when a
 * centre first enters an unblocked zone, before that step's motion. */
export function sinkReadout(state: { count: number; time: number }, elapsed: number) {
  const d = geometry.data(2)
  d[0] = state.count
  d[1] = state.time
  geometry.wasm.sink_readout(elapsed)
  return { count: state.count, rate: d[0]!, cycle: d[1]! }
}

export function sinkCycle(count: number, cycle: number) {
  return count ? cycle.toFixed(1) + ' s' : '-'
}

export function sinkDisplay({ count, rate, cycle }: ReturnType<typeof sinkReadout>,
  perMinute = rate.toFixed(1), seconds = sinkCycle(count, cycle)) {
  return { count, rate, cycle, readout: count + ' done  ' + perMinute + '/min  ' + seconds }
}

type Displays = NonNullable<BoxFrame['displays']>

/** A line reports feeder counters and outlet totals. Only the rate depends
 * on the sample time. Derive it when reading a frame so unchanged outlets
 * need no messages between completions. */
export function lineDisplays(base: Displays, elapsed: number): Displays {
  const result: Displays = Object.create(null)
  const rates = new Map<number, string>()
  for (const id of Object.keys(base)) {
    const row = base[id]!
    const count = row.count
    if (typeof count !== 'number' || !count) {
      result[id] = row
      continue
    }
    const cycle = row.cycle as number
    const { rate } = sinkReadout({ count, time: 0 }, elapsed)
    let text = rates.get(count)
    if (text === undefined) rates.set(count, text = rate.toFixed(1))
    result[id] = sinkDisplay({ count, rate, cycle }, text, row.seconds as string)
  }
  return result
}

export function sinkTags(op: SinkOp, values: ReturnType<typeof sinkReadout>, tags: Record<string, SignalValue>) {
  if (op.count) tags[op.count] = values.count
  if (op.rate) tags[op.rate] = values.rate
  if (op.cycle) tags[op.cycle] = values.cycle
}
