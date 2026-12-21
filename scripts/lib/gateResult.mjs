// A script's exit status decides the result. Its output supplies a hint and the
// explicit SKIP marker for a capability the machine lacks.
function classify({ code, out, timedOut, launchError, signal }) {
  if (launchError) return { cls: 'HARNESS', hint: launchError }
  if (timedOut) return { cls: 'HUNG', hint: 'script exceeded its time limit' }
  if (code !== 0) {
    const line = out.split('\n').find((s) => /^\s*(?:FAIL|✖)(?:\s|$)/.test(s))
    return { cls: 'FAILED', hint: line?.trim().slice(0, 120) || (signal ? 'signal ' + signal : 'exit ' + code) }
  }
  const skip = out.split('\n').find((s) => /^\s*(?:SKIP|SKIPPED|SKIPPING)\b/i.test(s))
  return skip ? { cls: 'SKIP', hint: skip.trim().slice(0, 120) } : { cls: 'PASS', hint: '' }
}

export function gateAttempt(run) {
  return { ...run, verdict: classify(run) }
}

// A serial reproduction helps diagnose a failure. It cannot establish the cause
// or invalidate evidence from the first browser.
export function gateResult(first, retry) {
  const attempts = retry ? [first, retry] : [first]
  const failed = attempts.some((r) => r.code !== 0 || r.timedOut || r.launchError)
  let verdict = first.verdict
  if (retry) {
    const { cls, hint } = first.verdict
    verdict = {
      cls: retry.verdict.cls === 'PASS' ? 'FLAKY' : cls,
      hint: `${cls} (${hint}), serial retry ${retry.verdict.cls}`,
    }
  }
  return { script: first.script, ms: first.ms, load: first.load, verdict, failed, attempts }
}
