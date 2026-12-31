import { describe, expect, it, vi } from 'vitest'
import { PilotState, pilotFrameTick, pilotInteract, updatePilotPrompt } from './pilot'
import type { EditorController } from '../controller'

/** a walk through a running line, with a product under the crosshair */
function walk(pilotPickUp: boolean, pilotPush: boolean) {
  const sim = { holdBody: vi.fn(), setPilotBody: vi.fn() }
  const view = {
    pilotLookBox: () => ({ partId: 'box', frameId: 7, size: [1, 1, 1] }),
    pilotLookDockLeaf: () => null,
    pilotHoldPoint: () => null,
    pilotLookParts: () => [],
    pilotBodyPosition: () => [1, 0, 2],
    setPilotSpeedLimit: vi.fn(),
    setPilotAimLive: vi.fn(),
  }
  const state = { mode: 'pilot', running: true, pilotPickUp, pilotPush, scene: { parts: [] } }
  const store = { getState: () => state, setPilotPrompt: vi.fn() }
  const ec = { sim, view, store, frozenCargo: new Set() } as unknown as EditorController
  const p = new PilotState()
  pilotFrameTick(p, ec, { ids: new Uint32Array([7]), partIds: ['box'] })
  updatePilotPrompt(p, ec)
  const prompt = store.setPilotPrompt.mock.lastCall![0]
  pilotInteract(p, ec)
  return { ec, p, state, prompt, pushed: sim.setPilotBody.mock.calls, held: sim.holdBody.mock.calls }
}

describe('Pilot Mode and products', () => {
  it.each([[true, true], [true, false], [false, true], [false, false]])('pick up %s and collide %s work on their own', (pickUp, push) => {
    const w = walk(pickUp, push)
    expect(w.pushed).toEqual(push ? [[[1, 0, 2]]] : [])
    expect(w.held).toEqual(pickUp ? [['box', true]] : [])
    expect(w.prompt).toBe(pickUp ? 'Pick up' : null)
  })

  it('still drops a carried product after picking up is switched off', () => {
    const w = walk(true, true)
    w.state.pilotPickUp = false
    pilotInteract(w.p, w.ec)
    expect(w.held).toEqual([['box', true], ['box', false]])
    expect(w.p.carry).toBeNull()
  })
})
