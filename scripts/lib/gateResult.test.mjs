import { expect, it } from 'vitest'
import { gateAttempt, gateResult } from './gateResult.mjs'

const attempt = (code, out, extra) => gateAttempt({ script: 'verify.mjs', ms: 100, code, out, ...extra })

it.each([
  [0, 'PASS', 'FLAKY'],
  [0, 'SKIP no adapter', 'FAILED'],
  [1, 'FAIL different reason', 'FAILED'],
])('keeps a failed assertion when a serial run exits %i with %s', (code, out, cls) => {
  const first = attempt(1, 'FAIL uncaptured WebGPU error\npage.goto: Timeout')
  const retry = attempt(code, out)
  const result = gateResult(first, retry)
  expect(first.verdict.cls).toBe('FAILED')
  expect(result.failed).toBe(true)
  expect(result.verdict.cls).toBe(cls)
  expect(result.attempts).toEqual([first, retry])
})

it('distinguishes a missing capability, a timeout, a launch failure and a passing test', () => {
  expect(gateResult(attempt(0, 'SKIPPED no WebGPU'))).toMatchObject({ failed: false, verdict: { cls: 'SKIP' } })
  expect(gateResult(attempt(124, '', { timedOut: true }))).toMatchObject({ failed: true, verdict: { cls: 'HUNG' } })
  expect(gateResult(attempt(null, '', { launchError: 'spawn EAGAIN' }))).toMatchObject({ failed: true, verdict: { cls: 'HARNESS' } })
  expect(gateResult(attempt(0, 'expected ReferenceError: x is not defined'))).toMatchObject({ failed: false, verdict: { cls: 'PASS' } })
})
