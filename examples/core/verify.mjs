// node examples/core/verify.mjs [jobs]
// Compare two changes without writing to the example project.
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { openCore } from '../../scripts/lib/core.mjs'

const api = await openCore()
try {
  const opened = await api.openPath(fileURLToPath(new URL('../projects/jam-detect', import.meta.url)))
  if (!opened.ok) throw Error(opened.error.message)
  const { session, revision } = opened.value
  async function call(op, args = {}) {
    const result = await api.request({ op, session, ...args })
    if (!result.ok) throw Error(result.error.message)
    return result.value
  }

  const { draft } = await call('begin', { revision })
  await call('edit', { draft, edits: [{ op: 'update', id: 'belt', params: { speed: 1.3 } }] })
  const { tests } = await call('project', { draft })
  const { results } = await call('sweep', {
    draft, jobs: Number(process.argv[2] ?? 1), test: tests[0], trace: ['Eye', 'JamAlarm'],
    variants: [
      { name: 'proposed' },
      { name: 'faster', params: { belt: { speed: 1.5 } } },
      { name: 'sensor failure', faults: [{ kind: 'sensorStuck', part: 'eye', at: 5, value: true }] },
    ],
  })
  for (const row of results) {
    if (row.error) throw Error(row.error)
    console.log(row.name, row.ok, row.worldHash, row.checks.filter(c => !c.ok))
  }
  assert.equal(results[0].ok, true)
  assert.equal(results[2].ok, false)

  const { run } = await call('start', { draft })
  await call('step', { run, steps: 30 })
  const { checkpoint } = await call('checkpoint', { run })
  const branch = await call('restore', { checkpoint })
  const [left, right] = await call('inspect', { runs: [run, branch.run], tags: ['BeltRun'] })
  assert.equal(left.worldHash, right.worldHash)
  assert.equal(left.plcHash, right.plcHash)
  await call('input', { run: branch.run, input: { type: 'forceTag', name: 'BeltRun', value: true } })
  console.log(await call('step', { run: branch.run, steps: 60, tags: ['BeltRun'] }))

  const verified = await call('test', { draft, trace: ['Eye'] })
  console.log(verified.passed ? await call('commit', { draft }) : await call('rollback', { draft }))
  assert.equal(verified.passed, true)
} finally {
  await api.dispose()
}
