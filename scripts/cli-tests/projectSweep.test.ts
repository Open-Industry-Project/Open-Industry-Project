/// <reference types="node" />
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'

const root = resolve(__dirname, '../..')
const project = 'examples/projects/jam-detect'

function sweep(variants: unknown[], status: number, ...options: string[]) {
  const run = spawnSync(process.execPath, ['scripts/sweep-project.mjs', project, '-', ...options], {
    cwd: root, encoding: 'utf8', input: JSON.stringify(variants), timeout: 60000,
  })
  expect(run.error).toBeUndefined()
  expect(run.status, run.stderr + run.stdout).toBe(status)
  const report = JSON.parse(run.stdout)
  expect(report.exitCode).toBe(status)
  return report
}

it('reproduces serial checks, final state, events, traces and cargo in input order across workers', () => {
  const scene = resolve(root, project, 'scene.json')
  const before = readFileSync(scene, 'utf8')
  const variants = [
    { name: 'baseline' },
    { name: 'fast', params: { belt: { speed: 1.5 } } },
    { name: 'typo', params: { belt: { sped: 1 } } },
    { name: 'absent', params: { missing: { speed: 1 } } },
    { name: 'again' },
  ]
  const opts = ['--test', project + '/tests/flow.test.json', '--cargo', '3,6', '--trace', 'Eye']
  const serial = sweep(variants, 3, '--jobs=1', ...opts)
  const parallel = sweep(variants, 3, '--jobs', '2', ...opts)
  expect(parallel).toEqual(serial)
  expect(parallel.results.map((r: { name: string }) => r.name)).toEqual(variants.map(v => v.name))
  const [first, fast, typo, absent, again] = serial.results
  expect(first).toMatchObject({ ok: true, steps: 720, measurements: { spawnedTotal: 6 } })
  expect(first.checks).toHaveLength(4)
  expect(first.cargo).toHaveLength(2)
  expect(first.trace[0].tag).toBe('Eye')
  expect(first.trace).not.toEqual(fast.trace)
  expect(first.worldHash).not.toBe(fast.worldHash)
  expect(first.plcHash).toEqual(expect.any(Number))
  expect(typo.error).toContain('sped')
  expect(absent.error).toContain('missing')
  expect(again).toEqual({ ...first, name: 'again' })
  expect(readFileSync(scene, 'utf8')).toBe(before)
})

it('isolates drive edits, timed interventions and inclined lanes across workers', () => {
  const variants = [
    { name: 'baseline' },
    { name: 'fast', params: { belt: { speed: 1.5 } } },
    { name: 'tilted', params: { belt: { segments: [[4, 5]] } } },
    { name: 'stop', inputs: [{ at: 7, tag: 'Stop', value: true }] },
    { name: 'stuck', faults: [{ kind: 'sensorStuck', at: 5, part: 'eye', value: true }] },
    { name: 'force', actions: [{ at: 8.1, type: 'setForces', forces: { BeltRun: false } }] },
    { name: 'late', inputs: [{ at: 11.999, tag: 'Stop', value: true }] },
    { name: 'again' },
  ]
  const opts = ['--test', project + '/tests/flow.test.json', '--cargo', '3,6', '--trace', 'Eye']
  const serial = sweep(variants, 3, '--jobs=1', ...opts)
  const [first, fast, tilted, stop, stuck, force, late, again] = serial.results
  expect(first).toMatchObject({ ok: true, steps: 720, measurements: { spawnedTotal: 6, liveCount: 6,
    completedTotal: 0, spawnThroughputPerMin: 30 } })
  expect(first.trace).not.toEqual(fast.trace)
  expect(first.worldHash).not.toBe(fast.worldHash)
  expect(first.plcHash).toEqual(expect.any(Number))
  expect(tilted.error).toBeUndefined()
  expect(tilted.steps).toBe(720)
  expect(tilted.worldHash).not.toBe(first.worldHash)
  for (const row of [stop, stuck, force]) {
    expect(row).toMatchObject({ ok: false, steps: 720 })
    expect(row.checks).toHaveLength(first.checks.length)
    expect(row.plcHash).not.toBe(first.plcHash)
    expect(row.cargo).toEqual(first.cargo)
  }
  expect(late.error).toMatch(/last simulated step/)
  expect(again).toEqual({ ...first, name: 'again' })
  expect(sweep(variants, 3, '--jobs', '2', ...opts)).toEqual(serial)
})

it('runs a fixed duration without any saved test or extra samples', () => {
  const [result, start] = sweep([{ name: 'idle' }, { name: 'running', inputs: [{ at: 0.1, tag: 'Start', value: true }] }], 0, '--seconds', '0.5').results
  expect(start.plcHash).not.toBe(result.plcHash)
  expect(result).toMatchObject({ ok: true, steps: 30, measurements: { simSeconds: .5 } })
  expect(result).not.toHaveProperty('cargo')
  expect(result).not.toHaveProperty('trace')
})

it('rejects ambiguous variants and invalid concurrency before starting workers', () => {
  const base = { name: 'base' }
  expect(sweep([base, base], 2).error).toMatch(/Duplicate/)
  expect(sweep([base], 2, '--jobs', '9').error).toMatch(/jobs/)
})
