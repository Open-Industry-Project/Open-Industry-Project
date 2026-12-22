import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, it, expect } from 'vitest'
import { readPartBehavior } from '../lib/partBehavior.mjs'

const example = 'examples/oip-script/cycle-counter'
const folders = []
function folder() {
  const dir = mkdtempSync(join(tmpdir(), 'oip-cli-part-'))
  folders.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it('keeps OIP source verbatim and refuses ambiguous or mislabeled behavior', () => {
  const dir = folder()
  const source = '\uFEFF// cycle\r\noip Cycle {}'
  writeFileSync(join(dir, 'behavior.oips'), source)
  expect(readPartBehavior(dir)).toMatchObject({ projectFile: 'behavior.oips', source })
  for (const file of ['behavior.js', 'behavior.ts', 'part.js']) {
    writeFileSync(join(dir, file), 'definePart({})')
    expect(readPartBehavior(dir).error).toContain(file)
    rmSync(join(dir, file))
  }
  writeFileSync(join(dir, 'behavior.oips'), 'definePart({})')
  expect(readPartBehavior(dir).error).toContain('behavior.oips')
  rmSync(join(dir, 'behavior.oips'))
  writeFileSync(join(dir, 'behavior.js'), source)
  expect(readPartBehavior(dir).error).toContain('behavior.oips')
  writeFileSync(join(dir, 'behavior.js'), 'definePart({})')
  expect(readPartBehavior(dir)).toMatchObject({ projectFile: 'behavior.js', source: 'definePart({})' })
})

it('check-part runs the counter and locates compiler errors in the same batch', () => {
  const bad = folder()
  copyFileSync(join(example, 'manifest.json'), join(bad, 'manifest.json'))
  writeFileSync(join(bad, 'behavior.oips'), 'oip Bad {\n  output ok: bool = "Ok";\n  write ok = typo;\n}')
  const run = spawnSync(process.execPath, ['scripts/check-part.mjs', example, bad, '--test', join(example, 'sequence.json'), '--json'], { encoding: 'utf8' })
  expect(run.status, run.stderr).toBe(1)
  const [counter, broken] = JSON.parse(run.stdout)
  expect(counter).toMatchObject({ ok: true, source: 'behavior.oips', test: { failures: [] } })
  expect(counter.test.samples.at(-1)).toMatchObject({ step: 66, actual: { 'tags.Busy': false, 'tags.Count': 0 } })
  expect(broken.problems).toMatchObject([{ kind: 'load', line: 3, column: 14, where: 'behavior.oips line 3:14' }])
}, 120_000)

it('check-part refuses a JavaScript part unless it is said to exist already', () => {
  const js = folder(), built = folder()
  for (const dir of [js, built]) copyFileSync(join(example, 'manifest.json'), join(dir, 'manifest.json'))
  writeFileSync(join(js, 'behavior.js'), 'definePart({ step() {} })')
  writeFileSync(join(built, 'part.js'), 'definePart({ step() {} })')
  const check = (...args) => {
    const run = spawnSync(process.execPath, ['scripts/check-part.mjs', ...args, '--json'], { encoding: 'utf8' })
    return { status: run.status, reports: JSON.parse(run.stdout) }
  }
  const refused = check(js, built, example)
  expect(refused.status).toBe(1)
  expect(refused.reports).toMatchObject([
    { ok: false, problems: [{ kind: 'frozen', where: 'behavior.js', message: expect.stringContaining('--existing-js') }] },
    { ok: false, problems: [{ kind: 'frozen', where: 'part.js' }] },
    { ok: true },
  ])
  expect(check(js, '--existing-js')).toMatchObject({ status: 0, reports: [{ ok: true, source: 'behavior.js' }] })
}, 120_000)

it('checks 10,000 scalar pairs with bounded summaries, readings and failures', () => {
  const dir = folder()
  copyFileSync(join(example, 'manifest.json'), join(dir, 'manifest.json'))
  const lines = f => Array.from({ length: 10_000 }, (_, i) => f(i))
  writeFileSync(join(dir, 'behavior.oips'), [
    'oip Bank {',
    ...lines(i => `input a${i}: dint = "Read${i}";`),
    ...lines(i => `output b${i}: dint = "Send${i}";`),
    ...lines(i => `write b${i} = a${i};`),
    '}',
  ].join('\n'))
  const path = join(dir, 'sequence.json')
  const expectWrong = Object.fromEntries(Array.from({ length: 25 }, (_, i) => ['tags.Send' + i, 1]))
  writeFileSync(path, JSON.stringify([
    { inputs: { Read9999: 42 }, expect: { 'tags.Send9999': 42 } },
    { steps: 2, expect: expectWrong },
  ]))
  const run = spawnSync(process.execPath, ['scripts/check-part.mjs', dir, '--test', path, '--checks-only', '--json'], {
    encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024,
  })
  expect(run.status, run.error?.message ?? run.stderr).toBe(1)
  const [report] = JSON.parse(run.stdout)
  expect(report).toMatchObject({
    ok: false, summary: { paramsOmitted: 19_800, signalsOmitted: 19_800 },
    test: { checks: 26, steps: 3, checkpoints: 2, omitted: 5 },
  })
  expect(report.test.samples[0]).toEqual({ step: 1, components: [], actual: { 'tags.Send9999': 42 } })
  expect(report.test.failures).toHaveLength(20)
  expect(report.test.failures[0]).toBe('Step 3 tags.Send0 expected 1, got 0')
}, 120_000)
