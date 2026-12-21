// The one worker every reader of the open program asks (program.worker.ts), and the order it is asked in.
//
// One worker, so the program is read once for all of them: the lint, the Inspector's tag fields and the Problems
// panel ask about the same text, and each stage of reading it (its structure, its problems, the compiled program) is
// kept in that one realm. The text is sent when it changes, not with every question.
//
// One question runs at a time. The lint goes first, since it is what someone typing is waiting for, and its work is
// the first part of the other two. Newer questions replace queued work of the same kind. Let the running
// request finish so the next edit can reuse its compiler state, even when the answer is already obsolete.
//
// Where there is no Worker (unit tests, a host that refuses one), or it fails, the answer is worked out on the page.

import { sourceEdit } from '../../plc/sourceEdit'
import type { ProgramAnswers, ProgramMessage, ProgramReply, ProgramRequest } from './programWorkerAsk'

export type Kind = keyof ProgramAnswers

/** What the service needs of a worker. */
export interface ProgramWorker {
  onmessage: ((e: MessageEvent<ProgramReply>) => void) | null
  onerror: ((e: unknown) => void) | null
  postMessage(message: ProgramMessage): void
  terminate(): void
}

/** the order questions are answered in */
const ORDER: readonly Kind[] = ['check', 'surface', 'facts', 'organizer']
const trace = typeof location !== 'undefined' && new URLSearchParams(location.search).has('hook')

/** Diff only at dispatch. A queued edit can become obsolete without ever
 * needing to compare or transfer its source. */
function update(previous: { id: number; source: string } | null, source: string) {
  if (!previous) return { source }
  if (previous.source === source) return { base: previous.id }
  const edit = sourceEdit(previous.source, source)
  return edit.insert.length === source.length ? { source } : { base: previous.id, edit }
}

interface Job {
  queuedAt: number
  keep: boolean
  kind: Kind
  ask: ProgramRequest
  /** answer it with what the worker said */
  resolve: (answer: unknown) => void
  /** answer it on the page */
  here: () => void
  /** tell its caller it went stale before it was answered */
  stale: () => void
  /** running, and no longer wanted: its reply is thrown away */
  dropped?: boolean
}

export class ProgramService {
  #worker: ProgramWorker | null = null
  /** Only acknowledged text can serve as an edit base. */
  #base: { id: number; source: string } | null = null
  #running: { id: number; job: Job; started: number } | null = null
  #queued = new Map<Kind, Job>()
  #edits: Job[] = []
  #nextId = 1

  /** `spawn` starts the worker; null where there is none to start. */
  constructor(private readonly spawn: (() => ProgramWorker) | null) {}

  /**
   * Ask one question. `here` works the answer out on the page, and `none` is what the caller is told when the
   * question went stale: a newer one of its kind was asked before it was answered.
   */
  request<K extends Kind>(ask: Extract<ProgramRequest, { kind: K }>, here: () => ProgramAnswers[K] | Promise<ProgramAnswers[K]>, none: ProgramAnswers[K], keep = false): Promise<ProgramAnswers[K]> {
    if (!this.spawn) return Promise.resolve(here())
    return new Promise((resolve, reject) => {
      const job: Job = {
        queuedAt: trace ? performance.now() : 0,
        keep,
        kind: ask.kind,
        ask,
        resolve: (answer) => resolve(answer as ProgramAnswers[K]),
        here: () => {
          try { resolve(here()) } catch (error) { reject(error) }
        },
        stale: () => {
          if (trace) performance.mark('oip:program', { detail: { event: 'stale', kind: ask.kind } })
          resolve(none)
        },
      }
      // A proposed edit and the open document both need an answer. A background
      // refresh of Problems must not cancel a machine import, or vice versa.
      if (keep) {
        this.#edits.push(job)
        this.#next()
        return
      }
      // A newer question replaces the one of its kind, and only that one. Readers do not all follow the program at
      // the same instant (the lint asks a moment after the store changes), so a question of another kind about
      // another text is still wanted by whoever asked it.
      this.#queued.get(ask.kind)?.stale()
      const running = this.#running?.job
      if (running?.kind === ask.kind && !running.keep && !running.dropped) {
        running.dropped = true
        running.stale()
      }
      this.#queued.set(ask.kind, job)
      this.#next()
    })
  }

  /** The worker failed: every question it had or was to get is answered on the page. */
  #failed(): void {
    const running = this.#running?.job
    const jobs = [...(running && !running.dropped ? [running] : []), ...ORDER.flatMap((k) => this.#queued.get(k) ?? []), ...this.#edits.splice(0)]
    if (trace) performance.mark('oip:program', { detail: { event: 'failure', waiting: jobs.length } })
    this.#running = null
    this.#queued.clear()
    const worker = this.#worker
    this.#worker = null
    this.#base = null
    worker?.terminate()
    for (const job of jobs) job.here()
  }

  #next(): void {
    if (this.#running) return
    const kind = ORDER.find((k) => this.#queued.has(k))
    const job = kind ? this.#queued.get(kind) : this.#edits.shift()
    if (!job) return
    if (kind) this.#queued.delete(kind)
    this.#dispatch(job)
  }

  #dispatch(job: Job): void {
    // Dispatch order can differ from request order because checks have priority.
    const id = this.#nextId++
    const started = trace ? performance.now() : 0
    this.#running = { id, job, started }
    const cold = !this.#worker
    try {
      if (!this.#worker) {
        const worker = this.#worker = this.spawn!()
        worker.onmessage = (e) => { if (this.#worker === worker) this.#answered(e.data) }
        worker.onerror = () => { if (this.#worker === worker) this.#failed() }
      }
      const { source, ...rest } = job.ask
      const delta = update(this.#base, source)
      // Count only UTF-16 source bytes, excluding protocol and controller metadata.
      if (trace) performance.mark('oip:program', { detail: {
        event: 'send', kind: job.kind, id, cold, restart: cold && id > 1,
        queueMs: started - job.queuedAt, prepareMs: performance.now() - started,
        payload: delta.source !== undefined ? 'snapshot' : delta.edit ? 'edit' : 'reuse',
        sourceBytes: (delta.source ?? delta.edit?.insert ?? '').length * 2, documentBytes: source.length * 2,
      } })
      this.#worker.postMessage({ ...rest, ...delta, id })
    } catch {
      this.#failed()
    }
  }

  #answered(reply: ProgramReply): void {
    if (!this.#running || this.#running.id !== reply.id) return
    const { job, started } = this.#running
    if (trace) performance.mark('oip:program', { detail: {
      event: 'reply', kind: job.kind, id: reply.id, status: reply.kind, dropped: !!job.dropped,
      backend: reply.backend ?? 'wasm', elapsedMs: reply.elapsedMs, roundTripMs: performance.now() - started,
    } })
    this.#running = null
    if (reply.kind === job.kind) {
      this.#base = { id: reply.id, source: job.ask.source }
      if (!job.dropped) job.resolve(reply.answer)
    } else {
      // A worker with no matching base can accept one complete snapshot.
      const retry = reply.kind === 'resync' && this.#base !== null
      this.#base = null
      if (!job.dropped) {
        if (retry) return this.#dispatch(job)
        job.here()
      }
    }
    this.#next()
  }
}
