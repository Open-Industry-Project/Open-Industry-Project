/// <reference lib="webworker" />
// Keep the editor's worker API and move stream decoding off its main thread.
// Native simulation, replay, and program checks run on `oip-headless.exe`.
// Projects needing JS `behavior.js` parts run in CEF's built-in Web Workers.
import '../core/lockdownBoot'
import { prepareCoreWasm } from '../core/wasmStore'
import type { NativeProgram, NativeProgramRequest } from './nativeProgram'
import type { NativeReview } from './nativeReview'
import type { MainToWorker, NativePorts } from './protocol'
import type { NativeWorldSession } from './nativeWorldSession'

let path = ''
let id = ''
let failed = false
const coreWasmReady = prepareCoreWasm()
void coreWasmReady.catch(() => {})
let queue: Promise<void> = coreWasmReady.catch(fail)
let active: AbortController | undefined
let web = false
let linked: Awaited<ReturnType<typeof import('./webWorld').webWorld>> | undefined
let beacon: Extract<MainToWorker, { type: 'beacon' }> | undefined
let compat: Worker | undefined
let session: NativeWorldSession | undefined
let review: NativeReview | undefined
let program: NativeProgram | undefined

function fail(error: unknown) {
  if (failed) return
  failed = true
  compat?.terminate()
  compat = undefined
  session?.fail(error)
  if (self.name === 'native-program' || self.name === 'native-replay') {
    // The session owner rejects the pending request and closes this pipe.
    self.reportError(error)
    return
  }
  self.postMessage({ type: 'error', message: String(error) })
}

async function stream(body: ReadableStream<Uint8Array>, consume: (bytes: Uint8Array) => void) {
  const reader = body.getReader()
  const header = new Uint8Array(4)
  let target = header
  let used = 0
  while (true) {
    const { value, done } = await reader.read()
    if (done) throw Error('Native simulation process exited')
    for (let i = 0; i < value.length;) {
      const n = Math.min(target.length - used, value.length - i)
      target.set(value.subarray(i, i + n), used)
      used += n
      i += n
      if (used !== target.length) continue
      used = 0
      if (target === header) {
        const length = new DataView(header.buffer).getUint32(0, true)
        if (!length || length > 256 * 1024 * 1024) throw Error('Invalid native simulation message')
        target = new Uint8Array(length)
      } else {
        consume(target)
        target = header
      }
    }
  }
}

async function open(world: boolean) {
  if (!world) {
    compat?.terminate()
    const worker = compat = review
      ? new Worker(new URL('./replay.worker.ts', import.meta.url), { type: 'module', name: 'replay' })
      : new Worker(new URL('./worker.ts', import.meta.url), { type: 'module', name: self.name })
    if (beacon) worker.postMessage(beacon)
    worker.onmessage = ({ data }) => {
      if (worker !== compat) return
      if (review && review.resumeBranch(data as { error?: unknown })) return
      if (data?.type === 'stepped' && session) {
        self.postMessage({ ...data, steps: session.countTransferredSteps(data.seq, data.steps) })
      } else self.postMessage(data)
    }
    worker.onerror = (e) => {
      if (worker === compat) fail(e.message || 'Compatibility simulation worker failed')
    }
    return
  }
  if (web) {
    const { webWorld } = await import('./webWorld')
    linked = await webWorld(bytes => {
      if (!review) return session!.receive(bytes)
      void review.receive(bytes).catch(fail)
      return true
    }, fail)
    return
  }
  const connection = active = new AbortController()
  const r = await fetch(path + 'world/' + id,
    { method: 'POST', mode: 'same-origin', redirect: 'error', signal: connection.signal })
  if (!r.ok || !r.body) throw Error(await r.text() || 'Native simulation unavailable')
  void stream(r.body, bytes => {
    if (connection !== active) return
    if (program) void program.receive(bytes).catch(fail)
    else if (review) void review.receive(bytes).catch(fail)
    else if (!session!.receive(bytes)) connection.abort()
  }).catch(error => {
    if (connection === active && !connection.signal.aborted) fail(error)
  })
}

async function close() {
  linked?.close()
  linked = undefined
  if (compat) {
    compat.terminate()
    compat = undefined
  }
  if (!active) return
  const old = active
  active = undefined
  old.abort()
  await fetch(path + 'close/' + id, { method: 'POST', mode: 'same-origin', redirect: 'error' })
  id = crypto.randomUUID()
  self.postMessage({ type: 'nativeSession', id })
}

async function legacy(message: MainToWorker) {
  if (!compat) throw Error('Compatibility simulation worker not open')
  if (message.type === 'sendRun') compat.postMessage(message, [message.port])
  else compat.postMessage(message)
}

function sendCompat(message: unknown) {
  if (!compat) throw Error('Compatibility replay worker not open')
  const port = message && typeof message === 'object' && 'port' in message ? message.port : undefined
  if (port instanceof MessagePort) compat.postMessage(message, [port])
  else compat.postMessage(message)
}

async function send(body: Uint8Array<ArrayBuffer>) {
  if (web) {
    if (!linked) throw Error('Simulation worker not open')
    return linked.send(body)
  }
  const r = await fetch(path + 'send/' + id, {
    method: 'POST', mode: 'same-origin', redirect: 'error',
    body: body.byteLength > 65536 ? new Blob([body]) : body,
  })
  if (!r.ok) throw Error(await r.text())
}

async function prepare(start: Extract<MainToWorker, { type: 'start' }>, commands: MainToWorker[], ports?: NativePorts) {
  const compiler = new Worker(new URL('./nativePlan.worker.ts', import.meta.url), {
    type: 'module', name: 'native-plan',
  })
  try {
    return await new Promise<Uint8Array<ArrayBuffer> | null>((resolve, reject) => {
      compiler.onerror = event => reject(Error(event.message || 'Scene binding failed'))
      compiler.onmessageerror = () => reject(Error('Invalid scene binding'))
      compiler.onmessage = ({ data }) => {
        if (data?.ports) {
          const program = commands.find(c => c.type === 'runProgram')
          if (program) session?.bindPorts(program.runs, data.ports)
          return
        }
        if (data?.reason) reject(Error(data.reason))
        else resolve(data)
      }
      compiler.postMessage({ start, commands, ports, publishPorts: !!session })
    })
  } finally {
    compiler.terminate()
  }
}

async function connect() {
  if (self.name === 'native-program') {
    const { NativeProgram } = await import('./nativeProgram')
    program = new NativeProgram({ open, close, send, post: message => self.postMessage(message) })
    return
  }
  if (self.name === 'native-replay') {
    const { NativeReview } = await import('./nativeReview')
    review = new NativeReview({ open, close, send, prepare, compat: sendCompat,
      async prepareModules() { await linked?.prepareModules() } })
    return
  }
  const [{ NativeWorldSession }, { encodeWorldCommand }] = await Promise.all([import('./nativeWorldSession'), import('../core/replayState')])
  session = new NativeWorldSession({
    open, close, legacy, web,
    async prepareModules() { await linked?.prepareModules() },
    transfer() { queue = queue.then(() => session!.transfer()).catch(fail) },
    prepare,
    initialize: send,
    world: message => send(encodeWorldCommand(message)),
    post: message => {
      const bytes = message.type === 'frame' && message.plc?.watchBytes
      self.postMessage(message, bytes ? [bytes] : [])
    },
  })
}

self.onmessage = ({ data }: MessageEvent<MainToWorker | { type: 'connect'; root: string; id: string } | { type: 'connectWeb' }>) => {
  if (data.type === 'connectWeb') {
    web = true
    queue = queue.then(() => connect()).catch(fail)
  } else if (web && data.type === 'warmup') {
    // A failed idle download is retried on Play and never blocks the command queue.
    void coreWasmReady.then(() => import('./webWorld')).then(m => m.warmWebWorld()).then(() => self.postMessage({
      type: 'ready', physicsVariant: 'rust-wasm', conveyorListener: 'native',
      hardwareConcurrency: navigator.hardwareConcurrency ?? 0, crossOriginIsolated: globalThis.crossOriginIsolated === true,
    })).catch(error => console.warn('[sim] Warmup failed', error))
  } else if (data.type === 'beacon') {
    beacon = data
  } else if (data.type === 'connect') {
    path = data.root
    id = data.id
    queue = queue.then(() => connect()).catch(fail)
  } else queue = queue.then(() => {
    if (!failed && program) return program.command(data as unknown as NativeProgramRequest)
    if (!failed && review) return review.command(data as unknown as Parameters<NativeReview['command']>[0])
    if (!failed) return session ? session.command(data) : legacy(data)
    if (data.type === 'sendRun') {
      data.port.postMessage(null)
      data.port.close()
    }
  }).catch(fail)
}
