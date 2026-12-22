/// <reference lib="webworker" />
// The thread a controller module runs on for the Rust world. The world's worker waits for each answer and ends this
// one when none comes (moduleHost.ts).
import { Ctl, ModuleRunner, Op, type ModuleStart } from './moduleRunner'

const runner = new ModuleRunner()

self.onmessage = ({ data }: MessageEvent<ModuleStart>) => {
  const { ctl } = data.buffers
  runner.start(data)
  for (;;) {
    Atomics.store(ctl, Ctl.State, 0)
    Atomics.notify(ctl, Ctl.State)
    while (Atomics.load(ctl, Ctl.State) === 0) Atomics.wait(ctl, Ctl.State, 0)
    // The next start is a message, which arrives only once this returns.
    if (ctl[Ctl.Op] === Op.Mail) return
    runner.run(data.buffers)
  }
}
self.postMessage('ready')
