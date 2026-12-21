// A fresh worker owns each project test run or standalone part sequence.
// Project runs stream progress. Part sequences return a single summary.

// First: part behaviors step in this worker, so it locks down before anything else runs (core/lockdownBoot.ts)
import '../../core/lockdownBoot'
import { prepareCoreWasm } from '../../core/wasmStore'
import { NO_SANDBOX, partSandboxActive } from '../../core/parts/partSandbox'
import type { ProjectJSON } from '../../core/project/project'
import type { PlcModule } from '../../plc/moduleProgram'
import type { PartSequenceAsk } from './partSequence'
import { runProjectTestsHere } from './projectTestsLoop'
import type { ProjectTestRun, ProjectTestsOptions } from './projectTestsRun'

export interface ProjectTestsAsk {
  project: ProjectJSON
  opts?: ProjectTestsOptions
  /** the page confines part code, so a worker that cannot refuses the run (core/parts/partSandbox.ts) */
  sandboxed?: boolean
  /** a program compiled outside the app, run in place of the project's. `steps` counts the steps taken, so the page
   *  can tell a long test from a program that never returned. */
  compiled?: { module: PlcModule; steps: SharedArrayBuffer }
}

export type ProjectTestsReply = { run: ProjectTestRun; done: number; total: number } | { finished: true } | { failed: string }

const send = (reply: ProjectTestsReply): void => self.postMessage(reply)
const coreWasmReady = prepareCoreWasm()
void coreWasmReady.catch(() => {})

self.onmessage = (e: MessageEvent<ProjectTestsAsk | PartSequenceAsk>) => {
  if ('sequence' in e.data) {
    const ask = e.data
    void coreWasmReady.then(() => import('./partSequence')).then(m => m.runPartSequenceHere(ask)).then(
      result => self.postMessage(result),
      () => self.postMessage({ failures: ['Could not load the part test runner'] }),
    )
    return
  }
  const ask = e.data
  const { compiled } = ask
  if (ask.sandboxed && !partSandboxActive()) return send({ failed: NO_SANDBOX })
  const steps = compiled ? new Int32Array(compiled.steps) : null
  const module = compiled && steps ? { module: compiled.module, onStep: () => void Atomics.add(steps, 0, 1) } : undefined
  void coreWasmReady
    .then(() => runProjectTestsHere(ask.project, (run, done, total) => send({ run, done, total }), ask.opts, undefined, module))
    .then(
      () => send({ finished: true }),
      (error: unknown) => send({ failed: error instanceof Error ? error.message : String(error) }),
    )
}
