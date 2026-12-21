import { onTestFinished } from 'vitest'
import { create, destroy, error, stepDirect, type BehaviorInput } from '../embeddedBehavior'

export function testPart(...args: Parameters<typeof create>) {
  const handle = create(...args)
  if (!handle) throw new Error(error())
  onTestFinished(() => destroy(handle))
  return handle
}

export function stepOutput(handle: number, input: BehaviorInput, dt: number) {
  const out = stepDirect(handle, input, dt)
  if (!out) throw new Error(error())
  return out
}

/** The next tick can reuse command buffers. Snapshot the tick a test wants to keep. */
export function stepSnapshot(handle: number, input: BehaviorInput, dt: number) {
  return structuredClone(stepOutput(handle, input, dt))
}
