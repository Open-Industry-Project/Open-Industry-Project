// Run npm run bench:behavior. Each sample advances the entire fleet one tick.
// The verbose reporter shows ticks per second. Divide 1000 by that rate for ms per tick.
import { describe, test } from 'vitest'
import { create, destroy, error, stepDirect, type BehaviorInput } from './embeddedBehavior'

const DT = 1 / 60

const PART = `definePart({
  params: { gain: { type: 'number', default: 2 } },
  joints: ['j1'],
  step(ctx) {
    const v = ctx.approach(ctx.readNumber('fb'), ctx.readNumber('speed') * ctx.params.gain, 5 * ctx.dt)
    ctx.writeNumber('fb', v)
    ctx.setSurfaceVelocity({ x: ctx.readTag('run') ? v : 0, y: 0, z: 0 })
    ctx.joints.j1 = Math.sin(ctx.simTime)
    if (ctx.rising('cmd')) ctx.writeTag('pulsed', true)
  },
})`

const off = { run: true, speed: 1.5, cmd: false }
const on = { ...off, cmd: true }

for (const count of [100, 1000]) {
  describe(`behavior tick - ${count} parts`, () => {
    for (const changing of [false, true]) {
      const label = changing ? 'stepDirect, toggling command' : 'stepDirect, steady command'
      test(label, async ({ bench }) => {
        const handles: number[] = []
        try {
          for (let i = 0; i < count; i++) {
            const handle = create(PART)
            if (!handle) throw new Error(error())
            handles.push(handle)
          }
          const input: BehaviorInput = { position: [0, 0, 0], forward: [1, 0, 0], tags: off }
          const advance = stepDirect // Keep Vitest's module getter outside the timed loop.
          let tick = 0
          await bench(label, () => {
            input.simTime = tick++ * DT
            input.tags = changing && tick % 2 ? on : off
            for (const handle of handles) {
              if (!advance(handle, input, DT)) throw new Error(error())
            }
          }).run()
        } finally {
          for (const handle of handles) destroy(handle)
        }
      })
    }
  })
}
