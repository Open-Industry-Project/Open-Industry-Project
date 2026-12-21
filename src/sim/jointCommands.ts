/** A rig usually issues the same joint commands in the same order each step.
 * Keep a bounded sequence so a held pose can reuse the published table.
 * The sequence includes repeated writes. The final write wins in the table. */
export class JointCommands {
  private readonly names: string[]
  private readonly values: Float64Array
  private size = 0
  private publishedSize = -1
  private published?: Record<string, number>
  private extra?: Record<string, number>

  constructor(capacity: number) {
    this.names = new Array<string>(capacity).fill('')
    this.values = new Float64Array(capacity)
  }

  begin(): void {
    this.size = 0
    this.extra = undefined
  }

  write(name: string, value: number): void {
    const i = this.size
    if (i === this.values.length || this.extra || typeof name !== 'string') {
      // Dynamic or repeated writes beyond the rig size use a fresh table.
      this.published = undefined
      ;(this.extra ??= this.table())[name] = value
      return
    }
    if (this.names[i] !== name || !Object.is(this.values[i], value)) {
      this.published = undefined
      this.names[i] = name
      this.values[i] = value
    }
    this.size++
  }

  finish(empty: Record<string, number>): Record<string, number> {
    if (this.extra) return this.extra
    if (!this.size) return empty
    if (!this.published || this.size !== this.publishedSize) {
      this.publishedSize = this.size
      // The applied pose and the publication cursor can retain the same commands.
      this.published = Object.freeze(this.table())
    }
    return this.published
  }

  private table(): Record<string, number> {
    const out: Record<string, number> = {}
    for (let i = 0; i < this.size; i++) out[this.names[i]!] = this.values[i]!
    return out
  }
}
