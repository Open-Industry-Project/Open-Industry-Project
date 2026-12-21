import initContacts from '../../sim/contactModule'
import { describe, expect, it } from 'vitest'
import type { TestSpec } from '../../core/project/projectTest'
import { authoredCaseCount, DEMO_SCAN_MS, demoProject } from './demoAcceptance'
import { createPlcDemoScene } from './demoScenes'
import { runProjectTest } from '../project/projectTestRunner'

// Headless demo cell acceptance test verifying the safety gate interlock stops the cell.

const Contacts = await initContacts()

describe('demo cell - headless acceptance run', () => {
  // The ladder (demoScenesSim.<rate>hz.test.ts) is only useful if it can fail, so stage a real stoppage: hold the
  // safety gate open. That is also a useful assertion on its own: the gate is a live interlock, and "the guard no longer
  // stops the cell" is the one regression here with a real-world safety consequence. The row rung must
  // break while the floor invariant still holds, which proves these checks read the world instead of
  // passing vacuously.
  //
  // Note the stimulus is Stop/Guard, not Start: measured, the demo program latches
  // `running` on its first scan whenever Stop is closed, so a Start press changes nothing about the
  // run (sensible for a showcase that should be alive the moment the page loads). A negative case
  // built on withholding Start would therefore pass and prove nothing.
  it('goes red when the safety gate is held open, and says which rung broke', () => {
    const scene = createPlcDemoScene()
    const authoredCases = authoredCaseCount(scene)
    const spec: TestSpec = {
      duration: 35,
      scanMs: DEMO_SCAN_MS,
      inputs: [
        { at: 0, tag: 'Stop', value: true },
        { at: 0, tag: 'Guard', value: false }, // gate open the whole run
      ],
      checks: [
        { probe: { count: { kind: 'box' } }, eventually: true, within: 30, min: authoredCases + 6 },
        { tag: 'RowReady', eventually: true, within: 30, equals: true },
        { probe: { count: { zone: { min: [-100, -5, -100], max: [100, -0.25, 100] } } }, always: true, equals: 0 },
      ],
    }

    const result = runProjectTest(Contacts, demoProject(scene), spec)
    expect(result.ok).toBe(false)
    expect(result.checks[1]!.ok).toBe(false) // the interlock held: no row ever forms
    expect(result.checks[1]!.detail).toContain('RowReady never reached')
    expect(result.checks[2]!.ok).toBe(true) // ...and the floor invariant still holds: not a vacuous red
  }, 120000)
})
