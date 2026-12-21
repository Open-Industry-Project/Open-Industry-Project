import { testTiming } from '../observationModule'
import { validateTestSpec, type TestSpec } from './projectTest'

const events = ['inputs', 'actions', 'uses', 'faults'] as const

/** A time inside the requested duration can still be too late. The final
 * input boundary is one step before the final observation. */
export function trialSteps(spec: TestSpec, hz: number): number {
  const timing = testTiming()
  const steps = timing.steps(spec.duration, hz)
  if (!Number.isSafeInteger(steps) || steps < 1) throw Error('Duration must cover a positive, safe number of steps')
  for (const key of events) {
    for (const [i, event] of (spec[key] ?? []).entries()) {
      const first = timing.first_step(event.at, hz)
      if (first >= steps) throw Error(`${key}[${i}] falls after the last simulated step`)
      if ('until' in event && event.until !== undefined && first >= timing.first_step(event.until, hz))
        throw Error(`${key}[${i}] ends before a simulated step can observe it`)
    }
  }
  return steps
}

/** A variant can add events but cannot change the checks or simulation rate. */
export function testVariant(base: TestSpec, variant: unknown, hz: number): TestSpec & { name: string } {
  if (!variant || typeof variant !== 'object' || Array.isArray(variant)) throw Error('Expected a variant object')
  const { name, ...more } = variant as Record<string, unknown>
  if (typeof name !== 'string' || !name.trim()) throw Error('Each variant needs a name')
  const schedule: Record<string, unknown> = { ...base, name }
  for (const [key, value] of Object.entries(more)) {
    const field = events.find(k => k === key)
    if (!field) throw Error(`Unknown field "${key}"`)
    if (!Array.isArray(value)) throw Error(`${key} must be an array`)
    schedule[field] = [...(base[field] ?? []), ...value]
  }
  const checked = validateTestSpec(schedule, { allowEmptyChecks: base.checks.length === 0 })
  if (!checked.ok) throw Error(checked.errors.join('; '))
  trialSteps(checked.spec, hz)
  return { ...checked.spec, name }
}
