// Checks and compiles the open program off the main thread, for the readers that only ask about it
// (programWorkerClient.ts): what it declares, and what is wrong with it. Checking costs about 19 ms per thousand
// lines and compiling about 30, on the page a stall once a program is a few thousand lines long. Working out the
// controller table it runs under reads the whole text too, so that is done here as well: the page hands over the
// program as the store holds it.
//
// It compiles as Play does, on the engine Play runs, so a program the engine refuses is a problem here before it is
// one at Play. This worker runs no SES lockdown, and needs none: a body is a WebAssembly module written from the
// checked program, and a name or a literal reaches it as a constant, so no text from the program is evaluated.
import { prepareCoreWasm } from '../../core/wasmStore'
import { installCompiler } from '../../plc/rustCompiler'
import { wasmCompiler } from '../../plc/rustCompilerWasm'
import { createProgramSession } from './programSession'
import type { ProgramMessage } from './programWorkerAsk'

installCompiler(wasmCompiler())
const answer = createProgramSession()
const coreWasmReady = prepareCoreWasm(['motion', 'axis', 'runtime'])
let queue: Promise<void> = coreWasmReady.catch(() => {})

self.onmessage = (e: MessageEvent<ProgramMessage>) => {
  queue = queue.then(async () => {
    await coreWasmReady
    self.postMessage(answer(e.data))
  }).catch((error: unknown) => self.reportError(error))
}
