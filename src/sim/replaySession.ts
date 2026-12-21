import { nativePipe } from './nativePipe'
import type { SimClient } from './client'
import type { BranchRequest, BranchResult } from './replayBranch'
import type { ReplaySample } from './stateAt'

export type ReplayRequest =
  | { seek: { time: number; variables: string[] } }
  | { branch: BranchRequest }

interface Pending {
  request: ReplayRequest
  resolve(value: ReplaySample | BranchResult): void
  reject(error: Error): void
}

/** One paused recording per worker. Send its log directly from the simulation, once.
 * Coalesce drag events while a previous reconstruction is still running. */
export class ReplaySession {
  private worker?: Worker
  private active?: Pending
  private queue: Pending[] = []
  private timer?: ReturnType<typeof setTimeout>
  private closed = false
  private readonly epoch: number

  constructor(private readonly sim: Pick<SimClient, 'sendRun' | 'runEpoch'> & { readonly linkedReplay?: boolean }) {
    this.epoch = sim.runEpoch
  }

  seek(time: number, variables: string[] = []): Promise<ReplaySample> {
    return this.ask({ seek: { time, variables } }) as Promise<ReplaySample>
  }

  branch(request: BranchRequest): Promise<BranchResult> {
    return this.ask({ branch: request }) as Promise<BranchResult>
  }

  private ask(request: ReplayRequest) {
    return new Promise<ReplaySample | BranchResult>((resolve, reject) => {
      if (this.closed) return reject(new DOMException('Replay closed', 'AbortError'))
      if ('seek' in request) {
        const abort = new DOMException('Replay seek superseded', 'AbortError')
        if (this.active && 'seek' in this.active.request) this.active.reject(abort)
        if (this.queue.length && 'seek' in this.queue.at(-1)!.request) this.queue.pop()!.reject(abort)
      }
      this.queue.push({ request, resolve, reject })
      this.next()
    })
  }

  private next() {
    if (this.sim.runEpoch !== this.epoch) return this.dispose()
    if (this.active || !this.queue.length) return
    this.active = this.queue.shift()!
    this.timer = setTimeout(() => this.dispose(new Error('Replay timed out')), 270000)
    try {
      if (this.worker) {
        this.worker.postMessage(this.active.request)
        return
      }
      const native = (globalThis as { __oipNative?: { token: string } }).__oipNative
      const webWorld = !native && (this.sim.linkedReplay ?? (typeof location !== 'undefined' && new URLSearchParams(location.search).get('world') === 'wasm'))
      const worker = this.worker = native ? nativePipe(native.token, 'replay')
        : webWorld ? new Worker(new URL('./native.worker.ts', import.meta.url), { type: 'module', name: 'native-replay' })
        : new Worker(new URL('./replay.worker.ts', import.meta.url), { type: 'module', name: 'replay' })
      if (webWorld) worker.postMessage({ type: 'connectWeb' })
      worker.onerror = e => this.dispose(new Error(e.message || 'Could not start replay'))
      worker.onmessage = ({ data }) => {
        if (!this.active || this.sim.runEpoch !== this.epoch) return this.dispose()
        clearTimeout(this.timer)
        if (data.error) this.active.reject(new Error(data.error))
        else this.active.resolve(data.value)
        this.active = undefined
        this.next()
      }
      const { port1, port2 } = new MessageChannel()
      worker.postMessage({ port: port1, ...this.active.request }, [port1])
      this.sim.sendRun(port2)
    } catch (error) {
      this.dispose(error instanceof Error ? error : new Error(String(error)))
    }
  }

  dispose(error: Error = new DOMException('Replay closed', 'AbortError')) {
    this.closed = true
    clearTimeout(this.timer)
    this.worker?.terminate()
    this.worker = undefined
    this.active?.reject(error)
    this.active = undefined
    for (const pending of this.queue) pending.reject(error)
    this.queue = []
  }
}
