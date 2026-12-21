import { vi } from 'vitest'
import type { PartDefinition } from '../../../src/core/parts/partApi'
import type { PartPackage } from '../../../src/core/parts/partPackage'
import * as scripts from '../../../src/core/parts/partScript'
import type { SimulationEngine } from '../../../src/sim/engine'
import type { Blade } from './compiler'

// Only this local benchmark can bind the trusted Rust file to an SDK callback.
// The rig and Inspector fields are identical to the OIP Script fixture.
export function mountBlade(template: PartPackage, initial: Blade) {
  const pkg = { ...template, behavior: '// Local Rust blade fixture' }
  delete pkg.scriptLinks
  let code = initial
  const instantiate = scripts.instantiatePartScript
  const hook = vi.spyOn(scripts, 'instantiatePartScript').mockImplementation(source => {
    if (source !== pkg.behavior) return instantiate(source)
    let progress = NaN
    let active = 0
    const def: PartDefinition = {
      params: pkg.params, joints: ['raise'], interactive: true, useParam: 'active',
      init(ctx) { active = Number(ctx.params.active) },
      react(ctx) {
        const tag = ctx.params.tag as string
        const driven = !!tag && ctx.tagDriven(tag)
        active = code.command(active, Number(ctx.used()), Number(driven), Number(driven && ctx.readTag(tag)))
        progress = code.advance(progress, active, ctx.dt)
        ctx.joints.raise = code.height(progress, ctx.params.raiseHeight as number, ctx.params.airPressureHeight as number)
        ctx.report('active', !!active)
        if (progress !== active) ctx.again()
      },
    }
    return { def, error: '' }
  })
  return {
    pkg,
    // The edit trial has one blade. A sleeping blade must also see a change on the next tick.
    swap(run: SimulationEngine, next: Blade) {
      code = next
      const bus = run.world['bus']
      for (const b of bus.behaviors) if (b.partId === 'stop') {
        b.sleep?.wake()
        bus.schedule.wake(b)
      }
    },
    dispose() { hook.mockRestore() },
  }
}
