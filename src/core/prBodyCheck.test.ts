// The pull request description check (scripts/check-pr-body.mjs): empty template sections, and the
// "Test change:" line a pull request owes when it changes what an existing test expects.
import { describe, expect, it } from 'vitest'

interface PrFile {
  filename: string
  status: string
  deletions?: number
  patch?: string
}
// @ts-expect-error - a plain .mjs script, untyped
const { changedExpectations, testChangeReason, problems } = (await import('../../scripts/check-pr-body.mjs')) as {
  changedExpectations: (files: PrFile[]) => string[]
  testChangeReason: (body: string) => string
  problems: (body: string, template: string, files: PrFile[] | null) => string[]
}

const TEMPLATE = '## What\n\n<!-- say what -->\n\n## Why\n'
const FILLED = '## What\n\nA thing.\n\n## Why\n\nA reason.\n'

const edit = (filename: string, patch: string, status = 'modified'): PrFile => ({
  filename,
  status,
  deletions: patch.split('\n').filter((line) => line.startsWith('-')).length,
  patch,
})

describe('changedExpectations', () => {
  it('counts an assertion removed or edited in an existing test', () => {
    const files = [edit('src/plc/scanSpeed.test.ts', '@@ -1,2 +1,2 @@\n-  expect(ratio).toBeGreaterThan(4)\n+  expect(ratio).toBeGreaterThan(2)')]
    expect(changedExpectations(files)).toEqual(['src/plc/scanSpeed.test.ts'])
  })

  it('counts a test that was turned off', () => {
    const files = [edit('src/a.test.ts', "@@ -1 +1 @@\n-  it('holds the floor', () => {\n+  it.skip('holds the floor', () => {")]
    expect(changedExpectations(files)).toEqual(['src/a.test.ts'])
  })

  it('counts a deleted test, an e2e gate and a line taken out of a recorded result', () => {
    const files = [
      { filename: 'src/b.test.ts', status: 'removed', deletions: 40 },
      edit('e2e/verify-draw-budget.mjs', '@@ -1 +1 @@\n-  assert(draws <= 900)\n+  assert(draws <= 1200)'),
      edit('test-corpus/behaviour.json', '@@ -1 +1 @@\n-  "hash": "aa"\n+  "hash": "bb"'),
      edit('src/editor/__snapshots__/partCensus.txt', '@@ -1 +1 @@\n-belt 4\n+belt 5'),
    ]
    expect(changedExpectations(files)).toEqual([
      'src/b.test.ts',
      'e2e/verify-draw-budget.mjs',
      'test-corpus/behaviour.json',
      'src/editor/__snapshots__/partCensus.txt',
    ])
  })

  it('leaves out a new test, added lines, setup edits and files that are not tests', () => {
    const files = [
      { filename: 'src/new.test.ts', status: 'added', deletions: 0, patch: '@@ -0,0 +1 @@\n+expect(1).toBe(1)' },
      edit('src/a.test.ts', '@@ -1 +1,2 @@\n   expect(a).toBe(1)\n+  expect(b).toBe(2)'),
      edit('src/c.test.ts', "@@ -1 +1 @@\n-const scene = load('old')\n+const scene = load('new')"),
      edit('src/core/thing.ts', '@@ -1 +1 @@\n-  assert(x)\n+  assert(y)'),
      edit('test-corpus/parts/belt.json', '@@ -1 +1,2 @@\n {\n+  "v2": "cc"'),
    ]
    expect(changedExpectations(files)).toEqual([])
  })

  it('counts a test file that lost lines when GitHub gives no patch', () => {
    expect(changedExpectations([{ filename: 'src/big.test.ts', status: 'modified', deletions: 3 }])).toEqual(['src/big.test.ts'])
    expect(changedExpectations([{ filename: 'src/big.test.ts', status: 'modified', deletions: 0 }])).toEqual([])
  })
})

describe('testChangeReason', () => {
  it('reads the reason, in a list item or bold too', () => {
    expect(testChangeReason('Test change: the floor counted warm-up scans')).toBe('the floor counted warm-up scans')
    expect(testChangeReason('- **Test change:** the old hash was of the unbuilt part')).toBe('the old hash was of the unbuilt part')
  })

  it('takes an empty line, the placeholder and a commented line as no reason', () => {
    expect(testChangeReason('Test change:')).toBe('')
    expect(testChangeReason('Test change: <reason>')).toBe('')
    expect(testChangeReason('<!-- Test change: because -->')).toBe('')
  })
})

describe('problems', () => {
  const lowered = [edit('src/a.test.ts', '@@ -1 +1 @@\n-  expect(n).toBe(4)\n+  expect(n).toBe(2)')]

  it('names each empty section', () => {
    expect(problems('## What\n\nA thing.\n', TEMPLATE, null)).toEqual(['The "Why" section is missing or empty.'])
  })

  it('asks for the reason when an expectation changed and none is given', () => {
    const found = problems(FILLED, TEMPLATE, lowered)
    expect(found).toHaveLength(1)
    expect(found[0]).toContain('`src/a.test.ts`')
    expect(found[0]).toContain('Test change: <reason>')
  })

  it('passes with the reason, and when the changed files are not known', () => {
    expect(problems(`${FILLED}\nTest change: the count included the spawner\n`, TEMPLATE, lowered)).toEqual([])
    expect(problems(FILLED, TEMPLATE, null)).toEqual([])
  })
})
