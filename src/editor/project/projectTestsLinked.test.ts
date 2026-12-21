import { expect, it, vi } from 'vitest'
import { PROJECT_VERSION, type ProjectJSON } from '../../core/project/project'
import { accumulationScene } from '../../sim/fixtures/oipConveyor'
import { runProjectTestsHere } from './projectTestsLoop'

// A missing linked module must not turn this into a test of the fallback.
vi.mock('../../sim/projectPhysics', () => ({
  projectPhysics: () => { throw Error('Unexpected script host') },
}))

function fixture(): ProjectJSON {
  const scene = accumulationScene('oip', 1)
  return {
    version: PROJECT_VERSION, name: 'Line', scene,
    simHz: 100, stScanMs: 10,
    stProgram: `VAR_OUTPUT Release : BOOL; END_VAR
      VAR n : DINT; END_VAR
      n := n + 1;
      Release := n >= 10 AND n < 20;`,
    tests: [
      { duration: 0.5, name: 'released', checks: [
        { tag: 'Release', equals: true, eventually: true, within: 0.2 },
        { tag: 'Release', equals: true, lasts: { min: 0.09, max: 0.11 } },
        { tag: 'Permit0', equals: true, always: true },
      ] },
      { duration: 0.5, checks: [
        { tag: 'Release', equals: { tag: 'Permit0' }, at: 0.3 },
        { tag: 'Release', equals: false, always: true },
        { tag: 'Release', equals: false, eventually: true, within: 0.2 },
        { tag: 'NotWired', equals: true, at: 0.3 },
      ] },
    ],
  }
}

it('reports evidence, warnings and missing tags from fresh Rust trials in order', async () => {
  const calls: string[] = []
  const results = await runProjectTestsHere(fixture(), (run, i, n) => calls.push(`${i}/${n} ${run.name}`))
  expect(calls).toEqual(['1/2 released', '2/2 test-2'])
  expect(results.map(r => r.error)).toEqual([undefined, undefined])
  expect(results[0]!.ok).toBe(true)
  const [reached, duration] = results[0]!.result!.checks
  expect(reached!.satisfiedAt).toBeCloseTo(0.1, 1)
  expect(duration!.detail).toContain('lasted 0.1s')
  expect(results[1]!.ok).toBe(false)
  const [compare, always, early, missing] = results[1]!.result!.checks
  expect(compare).toMatchObject({ ok: false, failedAt: 0.3, detail: 'Release was false at t=0.3s, expected = Permit0 (true)' })
  expect(always!.failedAt).toBe(reached!.satisfiedAt)
  expect(always!.detail).toContain('Release became true')
  expect(early!.warning).toContain('already true')
  expect(missing!.detail).toContain('never appeared')
  expect(missing!.detail).toContain('Permit0')
  expect(results[1]!.facts?.beforeFailure?.check).toBe(1)
})

it('reports a linked execution error without retrying in the script host or affecting the next test', async () => {
  const project = fixture()
  const passing = project.tests![0]!
  project.tests = [{
    ...passing, name: 'bad write', actions: [{ at: 0.05, type: 'writePlcVars', values: { Missing: 1 } }],
  }, passing]
  const results = await runProjectTestsHere(project)
  expect(results[0]).toMatchObject({ ok: false, error: expect.stringContaining('Unknown PLC variable Missing') })
  expect(results[1]?.ok).toBe(true)
})

it('cancels between two linked trials without publishing the second result', async () => {
  const abort = new AbortController()
  const done = vi.fn(() => abort.abort())
  await expect(runProjectTestsHere(fixture(), done, undefined, abort.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(done).toHaveBeenCalledOnce()
  expect(done.mock.calls[0]).toMatchObject([{ ok: true }, 1, 2])
})
