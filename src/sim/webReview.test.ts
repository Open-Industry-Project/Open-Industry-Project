import { expect, it, vi } from 'vitest'
import contacts from './contactModule'
import { SimulationEngine } from './engine'
import { accumulationScene } from './fixtures/oipConveyor'
import { NativeReview } from './nativeReview'
import { readWorldPacket } from './nativeWorldFrame'
import { prepareNativeWorld } from './nativeWorldPlan'
import { webWorld } from './webWorld'
import { openWorld } from './worldModule'

async function connection(responses: Uint8Array[], rebind: boolean) {
  const receive = (bytes: Uint8Array) => { responses.push(bytes); return true }
  if (!rebind) return webWorld(receive, error => { throw error })
  // Without a catalog, the first seek must request a bound scene from the editor.
  const world = await openWorld(receive)
  return { send: world.command, close() {} }
}

it.each([
  { periodSec: 0.01, rebind: false }, { periodSec: 0.0001, rebind: false }, { periodSec: 0.01, rebind: true },
])('verifies a conveyor recording and isolates branch edits at $periodSec s in Wasm (rebind $rebind)', async ({ periodSec, rebind }) => {
  const scene = accumulationScene('oip', 1, 1)
  const engine = new SimulationEngine(await contacts(), scene, { hz: 60, recordInputs: true })
  const source = 'VAR_OUTPUT Release: BOOL; END_VAR VAR Count: DINT; END_VAR Count := Count + 1; Release := Count > 180;'
  const responses: Uint8Array[] = []
  const transport = await connection(responses, rebind)
  const posted = vi.fn()
  vi.stubGlobal('self', { postMessage: posted })
  let binds = 0
  const review = new NativeReview({
    async open(world) { expect(world).toBe(true) },
    async close() { transport.close() },
    async send(bytes) { transport.send(bytes) },
    async prepare(start, commands, ports) {
      binds++
      const plan = await prepareNativeWorld(start, commands, ports)
      return new TextEncoder().encode(JSON.stringify({ type: 'init', plan, commands }))
    },
    compat() { throw Error('Unexpected replay handoff') },
  })
  async function response(type: string) {
    const bytes = responses.shift()!
    const { message } = readWorldPacket(bytes)
    expect(message, message.reason).toMatchObject({ type })
    await review.receive(bytes)
    return posted.mock.lastCall?.[0].value
  }
  try {
    engine.input({ type: 'setDrivenTags', tags: ['Release'] })
    engine.input({ type: 'runProgram', runs: [{ source, controller: null, periodSec }] })
    for (let i = 0; i < 120; i++) engine.step()
    const log = engine.readRun()!
    const seek = { time: 2, variables: ['Count'] }
    await review.command({ log, seek })
    if (rebind) await response('needsPlan')
    const end = await response('frame')
    expect(binds).toBe(rebind ? 1 : 0)
    expect(end).toMatchObject({ worldHash: log.finalWorld, plcHash: log.checks[1]!.plc })
    await review.command({ seek: { ...seek, time: 1 } })
    const earlier = await response('frame')
    expect(earlier).toMatchObject({ worldHash: log.checks[0]!.world, plcHash: log.checks[0]!.plc })
    const count = earlier.states[0].plc.variables.Count
    expect(count).toBeGreaterThan(90)
    // A 100 microsecond period exceeds the per-step budget. Both hosts
    // should publish all 64 completed releases and keep replay running.
    if (periodSec === 0.0001) expect(end.states[0].plc.variables.Count - count).toBe(60 * 64)
    await review.command({ branch: { start: 60, variables: ['Count'] } })
    expect(await response('branchFrame')).toMatchObject({ step: 60, source, watch: { Count: count } })
    await review.command({ branch: { source: source.replace('Count + 1', 'Count + 2') } })
    expect(await response('branchFrame')).toMatchObject({ accepted: true })
    await review.command({ branch: { advance: 60 } })
    expect((await response('branchFrame')).watch.Count).toBeGreaterThan(end.states[0].plc.variables.Count)
    await review.command({ seek })
    expect(await response('frame')).toEqual(end)
  } finally {
    vi.unstubAllGlobals()
    transport.close()
    engine.dispose()
  }
})
