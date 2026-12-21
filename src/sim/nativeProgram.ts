interface Transport {
  open(world: boolean): Promise<void>
  close(): Promise<void>
  send(body: Uint8Array<ArrayBuffer>): Promise<void>
  post(message: unknown): void
}

interface ProgramEdit {
  from: number
  to: number
  insert: string
}

export interface NativeProgramRequest {
  id: number
  kind: string
  source?: string
  base?: number
  edit?: ProgramEdit
  [key: string]: unknown
}

// Route standard single-controller ST queries through `oip-headless --program-worker`.
// If Rust replies `unsupported` or cannot open, hand the reconstructed source back to
// the caller so CEF's built-in `program.worker.ts` handles the session.
export class NativeProgram {
  private source = ''
  private revision = 0
  private opened = false
  private pending?: NativeProgramRequest

  constructor(private readonly io: Transport) {}

  private track(msg: NativeProgramRequest): boolean {
    if (!Number.isSafeInteger(msg.id) || msg.id <= this.revision) return false
    if (msg.source !== undefined) {
      if (typeof msg.source !== 'string' || msg.base !== undefined || msg.edit !== undefined) return false
      this.source = msg.source
    } else {
      if (!this.revision || msg.base !== this.revision) return false
      if (msg.edit !== undefined) {
        const { from, to, insert } = msg.edit
        if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || typeof insert !== 'string'
          || from < 0 || from > to || to > this.source.length) return false
        this.source = this.source.slice(0, from) + insert + this.source.slice(to)
      }
    }
    this.revision = msg.id
    return true
  }

  async command(msg: NativeProgramRequest) {
    const valid = this.track(msg)
    if (!this.opened) {
      this.opened = true
      try {
        await this.io.open(true)
      } catch {
        this.io.post({ id: msg.id, kind: 'unsupported', ...(valid ? { source: this.source } : {}) })
        return
      }
    }
    this.pending = valid ? msg : undefined
    return this.io.send(new TextEncoder().encode(JSON.stringify(msg)))
  }

  async receive(bytes: Uint8Array) {
    const reply = JSON.parse(new TextDecoder().decode(bytes)) as { kind?: string; id?: number }
    const req = this.pending
    this.pending = undefined
    if (reply.kind === 'unsupported') {
      if (!req) throw Error('Unexpected unsupported program reply')
      await this.io.close()
      this.io.post({ id: req.id, kind: 'unsupported', source: this.source })
      return
    }
    this.io.post(reply)
  }
}
