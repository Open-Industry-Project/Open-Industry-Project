import { expect, vi } from 'vitest'
import type { SceneJSON } from '../../core/types'
import { FrameWireDecoder } from '../frameDecode'
import { NativeReview } from '../nativeReview'
import { readWorldPacket } from '../nativeWorldFrame'
import { NativeWorldSession } from '../nativeWorldSession'
import type { MainToWorker, WorkerToMain } from '../protocol'
import { encodeWorldCommand as encode } from '../../core/replayState'
import { worldCatalog } from '../webWorld'
import { openWorld } from '../worldModule'

export { encode }

export async function linked(scene: SceneJSON, commands: MainToWorker[] = []) {
  const posted: WorkerToMain[] = []
  const legacy: MainToWorker[] = []
  const frames = new FrameWireDecoder()
  let transfers = 0
  // Frames are paced by the clock and only the first carries the watch layout. On the
  // machine's clock a slow run would split one request over several frames.
  let clock = 0
  const world = await openWorld(bytes => session.receive(bytes), () => clock)
  world.catalog(await worldCatalog())
  const session = new NativeWorldSession({
    web: true,
    async open() {},
    async close() {},
    async prepare() { throw Error('Expected the Rust scene compiler') },
    async initialize() { throw Error('Unexpected prepared plan') },
    async legacy(message) { legacy.push(message) },
    async world(message) { world.send(message) },
    post(message) {
      if (message.type === 'frame') frames.accept(message)
      posted.push(message)
    },
    transfer() { transfers++ },
  })
  async function step(steps: number, seq: number) {
    clock += 1000
    await session.command({ type: 'step', steps, seq })
    for (let i = 0; i <= steps; i++) {
      world.pump()
      const reply = posted.at(-1)
      if (reply?.type === 'stepped' && reply.seq === seq) break
    }
    expect(posted.at(-1)).toMatchObject({ type: 'stepped', steps, seq })
    return posted.filter(m => m.type === 'frame').at(-1)!
  }
  async function readRun(seq: number) {
    await session.command({ type: 'readRun', seq })
    const reply = posted.at(-1)!
    if (reply.type !== 'runLog' || !reply.log) throw Error('Missing recorded inputs')
    return reply.log
  }
  async function livePort() {
    const { port1, port2 } = new MessageChannel()
    await session.command({ type: 'sendRun', port: port2 })
    return port1
  }
  await session.command({ type: 'start', scene, hz: 100, deferStepping: true, recordInputs: true })
  for (const command of commands) await session.command(command)
  await session.command({ type: 'setPaused', paused: true })
  await session.command({ type: 'beginStepping' })
  expect(posted[0]).toMatchObject({ type: 'ready', physicsVariant: 'rust-wasm' })
  return { session, legacy, posted, frames, step, pump: world.pump, readRun, livePort, get transfers() { return transfers } }
}

export async function linkedReview() {
  const responses: Uint8Array[] = []
  const replay = await openWorld(packet => responses.push(packet))
  replay.catalog(await worldCatalog())
  const review = new NativeReview({
    async open(world) { expect(world).toBe(true) },
    async close() {},
    async send(bytes) { replay.command(bytes) },
    async prepare() { throw Error('Unexpected replay rebind') },
    compat() { throw Error('Unexpected replay handoff') },
  })
  return async (request: Parameters<NativeReview['command']>[0]) => {
    await review.command(request)
    const bytes = responses.shift()!
    const { message } = readWorldPacket(bytes)
    expect(message.type, message.reason).toMatch(/^(?:frame|branchFrame)$/)
    const postMessage = vi.fn()
    vi.stubGlobal('self', { postMessage })
    try {
      await review.receive(bytes)
      return postMessage.mock.lastCall![0].value
    } finally {
      vi.unstubAllGlobals()
    }
  }
}
