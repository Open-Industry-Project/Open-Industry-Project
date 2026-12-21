import { spawnSync } from 'node:child_process'
import { expect, it } from 'vitest'

it('keeps a locked session across malformed lines, batches and parallel draft experiments', () => {
  const session = 's1', draft = 'd1'
  const variants = [{ name: 'first' }, { name: 'bad', params: { absent: { speed: 1 } } }, { name: 'last' }]
  const serial = { op: 'sweep', session, variants, seconds: 0.3 }
  const parallel = { ...serial, jobs: 2 }
  const input = [
    'not JSON',
    JSON.stringify([{ op: 'stats', session }, { op: 'begin', session, revision: 0 }]),
    ...[
      serial, { op: 'stats', session }, parallel,
      { op: 'edit', session, draft, edits: [{ op: 'settings', simHz: 100 }] },
      { ...parallel, draft }, parallel,
      { op: 'rollback', session, draft },
      { op: 'save', session, format: 'oip' },
      { op: 'close', session },
    ].map(row => JSON.stringify(row)),
  ].join('\n')
  const processResult = spawnSync(process.execPath, ['scripts/core.mjs', 'examples/projects/jam-detect'], {
    input, encoding: 'utf8', timeout: 120000, maxBuffer: 8 * 1024 * 1024,
  })
  expect(processResult.error).toBeUndefined()
  expect(processResult.status, processResult.stderr).toBe(0)
  const [opened, error, batch, base, stats, first, edit, proposal, again, discarded, saved, closed] =
    processResult.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line))
  expect(opened.value.session).toBe(session)
  expect(error.error.code).toBe('invalid_json')
  expect(batch[1].value).toEqual({ draft })
  expect(stats.value).toMatchObject({ linkedBuilds: 1, linkedHits: 1, layoutBuilds: 0 })
  expect(first.value).toEqual(base.value)
  expect(first.value.results[1].error).toContain('absent')
  expect(edit.ok).toBe(true)
  expect(proposal.value.results[0].steps).toBe(30)
  expect(again.value).toEqual(base.value)
  expect(again.value.results[0].steps).toBe(18)
  expect(discarded.ok).toBe(true)
  expect(saved.value.type).toBe('Uint8Array')
  expect(Buffer.from(saved.value.base64, 'base64').subarray(0, 2).toString()).toBe('PK')
  expect(closed.value.closed).toBe(session)
}, 130000)
