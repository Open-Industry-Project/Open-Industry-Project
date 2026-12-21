import { signalColumns } from './signalModule'

export type SignalValue = boolean | number | string

/** Valid for one scan boundary. Readers replace the object when slot numbers change. */
export interface SignalReader {
  readonly revision: number
  /** Borrow both columns for one bulk read. The numeric backing can change on a rebind. */
  readonly slotKinds?: Uint8Array
  readonly slotNumbers?: Float64Array
  bind(names: readonly string[]): Int32Array
  read(slot: number): SignalValue | undefined
  /** An immutable view of this revision, expanded only on request. */
  capture?(): () => Readonly<Record<string, SignalValue>>
}

const enum Kind { Missing, Bool, Number, Text, TextChanged }

const emptyKinds = new Uint8Array()
const emptyNumbers = new Float64Array()

function numeric(value: SignalValue | undefined): number {
  return typeof value === 'number' ? value : value === true ? 1 : 0
}

function valueAt(kinds: Uint8Array, numbers: Float64Array, texts: (string | undefined)[] | undefined, i: number): SignalValue | undefined {
  switch (kinds[i]) {
    case Kind.Bool: return numbers[i] !== 0
    case Kind.Number: return numbers[i]!
    case Kind.Text: return texts![i]
    default: return undefined
  }
}

/** One slot per writer in attachment order. A layout change creates a new
 * image, so compiled readers can check their bindings by identity. */
export class SignalImage implements SignalReader {
  private readonly columns?: ReturnType<typeof signalColumns>
  private readonly kinds: Uint8Array
  private numbers: Float64Array
  private texts?: (string | undefined)[]
  private capturedRevision = -1
  private captured?: () => Readonly<Record<string, SignalValue>>
  private readonly slots = new Map<string, number>()
  private queued = 0

  constructor(readonly names: readonly string[], initial?: readonly SignalValue[]) {
    if (names.length) this.columns = signalColumns(names.length)
    this.kinds = this.columns?.kinds ?? emptyKinds
    this.numbers = this.columns?.numbers ?? emptyNumbers
    for (let i = 0; i < names.length; i++) {
      this.slots.set(names[i]!, i)
      if (initial) this.queue(i, initial[i])
    }
    this.flush()
  }

  get revision(): number { return this.columns?.runtime.revision() ?? 0 }

  /** A duplicate name resolves to its last writer. Missing bindings read undefined. */
  slot(name: string): number { return this.slots.get(name) ?? -1 }

  bind(names: readonly string[]): Int32Array {
    return Int32Array.from(names, name => this.slot(name))
  }

  /** Rebind on layout changes only. The same column feeds component readers
   * and the native motion batch. Detach before releasing its backing memory. */
  bindNumbers(storage?: Float64Array): void {
    if (storage && storage.length !== this.names.length) throw Error('Signal column length mismatch')
    const numbers = this.columns?.numbers ?? emptyNumbers
    storage?.set(numbers)
    this.numbers = storage ?? numbers
  }

  /** Booleans occupy 0/1. Missing and text slots have zero numeric value. */
  numeric(i: number): number { return this.numbers[i] ?? 0 }

  get slotKinds(): Uint8Array { return this.kinds }
  get slotNumbers(): Float64Array { return this.numbers }

  read(i: number): SignalValue | undefined {
    return valueAt(this.kinds, this.numbers, this.texts, i)
  }

  /** The last scan can outlive the live slots. Keep their compact values
   * and expand names only when a monitor or recording asks for them. */
  capture() {
    if (this.captured && this.capturedRevision === this.revision) return this.captured
    const names = this.names
    const kinds = this.kinds.slice(), numbers = this.numbers.slice(), texts = this.texts?.slice()
    let tags: Record<string, SignalValue> | undefined
    this.capturedRevision = this.revision
    return this.captured = () => {
      if (tags) return tags
      const table: Record<string, SignalValue> = Object.create(null)
      for (let i = 0; i < names.length; i++) {
        const value = valueAt(kinds, numbers, texts, i)
        if (value !== undefined) table[names[i]!] = value
        else delete table[names[i]!]
      }
      return tags = table
    }
  }

  private kind(i: number, value: SignalValue | undefined): number {
    if (typeof value === 'string') {
      this.texts ??= new Array<string | undefined>(this.names.length).fill(undefined)
      if (value === this.texts[i]) return Kind.Text
      this.texts[i] = value
      return Kind.Text | Kind.TextChanged
    }
    if (this.kinds[i] === Kind.Text) this.texts![i] = undefined
    return typeof value === 'boolean' ? Kind.Bool : typeof value === 'number' ? Kind.Number : Kind.Missing
  }

  write(i: number, value: SignalValue | undefined): void {
    this.flush()
    const c = this.columns!
    c.runtime.write(i, this.kind(i, value), numeric(value))
    if (this.numbers !== c.numbers) this.numbers[i] = c.numbers[i]!
  }

  /** Queue a part's outputs in writer order. A repeated slot needs the
   * preceding write committed first for text changes and edge history. */
  queue(i: number, value: SignalValue | undefined): void {
    const c = this.columns!
    if (this.queued && c.changed[this.queued - 1]! >= i) this.flush()
    c.changed[this.queued++] = i
    c.pendingKinds[i] = this.kind(i, value)
    c.pendingNumbers[i] = numeric(value)
  }

  /** Close the parts phase before any reader borrows the image. */
  flush(): void {
    if (!this.queued) return
    const c = this.columns!
    if (!c.runtime.scatter(this.queued)) throw Error('Invalid signal write list')
    if (this.numbers !== c.numbers) for (let j = 0; j < this.queued; j++) {
      const slot = c.changed[j]!
      this.numbers[slot] = c.numbers[slot]!
    }
    this.queued = 0
  }

  /** Commit the controller and link snapshot in one pass. The motion kernel
   * has its own allocation and receives the numeric column before any part runs. */
  latch(tags: Readonly<Record<string, SignalValue>>, initial: boolean, changed: number[]): void {
    this.flush()
    const c = this.columns
    if (!c) return
    for (let i = 0; i < this.names.length; i++) {
      const value = tags[this.names[i]!]
      c.pendingKinds[i] = this.kind(i, value)
      c.pendingNumbers[i] = numeric(value)
    }
    const count = c.runtime.latch(initial)
    if (this.numbers !== c.numbers) this.numbers.set(c.numbers)
    for (let i = 0; i < count; i++) changed.push(c.changed[i]!)
  }
}
