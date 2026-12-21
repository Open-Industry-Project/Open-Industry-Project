import { PlcGroup, type PlcRun } from './plcGroup'
import { PlcThread, type PlcThreadTransport } from './plcThread'
import { PlcThreadServer, statsOf } from './plcThreadServer'
import { Ctl, newPlcThreadMemory } from './plcThreadWire'

/** Use the worker's shared buffers and dispatch. Serve each request synchronously in the test. */
export function threaded(runs: readonly PlcRun[]): { thread: PlcThread; group: PlcGroup; asks: () => number } {
  const memory = newPlcThreadMemory()
  const group = new PlcGroup(runs)
  const planned = group.watchPlan()!
  const copy = new SharedArrayBuffer(planned.memory.byteLength)
  const server = new PlcThreadServer(group, memory, { from: planned.memory, to: copy, ...(planned.refresh ? { refresh: planned.refresh } : {}) })
  const ctl = new Int32Array(memory.ctl)
  let asks = 0
  const transport: PlcThreadTransport = {
    wake: () => {
      asks++
      server.serve()
      ctl[Ctl.Ask] = 0
      ctl[Ctl.Done] = 1
    },
    wait: () => ctl[Ctl.Done] === 1,
    stop: () => {},
  }
  const thread = new PlcThread(memory, transport, { memory: copy, layout: planned.layout, stats: statsOf(group) })
  return { thread, group, asks: () => asks }
}
