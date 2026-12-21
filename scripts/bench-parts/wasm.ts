// Binary writer for the synthetic JavaScript to WebAssembly benchmark.
export const I32 = 0x7f
export const F64 = 0x7c

export class Bytes {
  buf = new Uint8Array(1024)
  len = 0
  #room(n: number): void {
    if (this.len + n <= this.buf.length) return
    const next = new Uint8Array(Math.max(this.buf.length * 2, this.len + n))
    next.set(this.buf.subarray(0, this.len))
    this.buf = next
  }
  u8(b: number): this {
    this.#room(1)
    this.buf[this.len++] = b
    return this
  }
  op(...b: number[]): this {
    this.#room(b.length)
    for (const x of b) this.buf[this.len++] = x
    return this
  }
  uleb(n: number): this {
    this.#room(6)
    do {
      let b = n % 128
      n = Math.floor(n / 128)
      if (n !== 0) b |= 0x80
      this.buf[this.len++] = b
    } while (n !== 0)
    return this
  }
  /** a signed whole number (any that a double holds exactly) */
  sleb(n: number): this {
    this.#room(11)
    for (;;) {
      const b = ((n % 128) + 128) % 128
      n = Math.floor(n / 128)
      if ((n === 0 && (b & 0x40) === 0) || (n === -1 && (b & 0x40) !== 0)) {
        this.buf[this.len++] = b
        return this
      }
      this.buf[this.len++] = b | 0x80
    }
  }
  /** a signed whole number of up to 64 bits (an i64.const's) */
  slebBig(v: bigint): this {
    this.#room(11)
    let n = BigInt.asIntN(64, v)
    for (;;) {
      const b = Number(n & 0x7fn)
      n >>= 7n
      if ((n === 0n && (b & 0x40) === 0) || (n === -1n && (b & 0x40) !== 0)) {
        this.buf[this.len++] = b
        return this
      }
      this.buf[this.len++] = b | 0x80
    }
  }
  f64(x: number): this {
    this.#room(8)
    new DataView(this.buf.buffer, this.buf.byteOffset).setFloat64(this.len, x, true)
    this.len += 8
    return this
  }
  name(s: string): this {
    this.uleb(s.length)
    for (let i = 0; i < s.length; i++) this.u8(s.charCodeAt(i))
    return this
  }
  bytes(other: Bytes): this {
    this.#room(other.len)
    this.buf.set(other.buf.subarray(0, other.len), this.len)
    this.len += other.len
    return this
  }
  done(): Uint8Array {
    return this.buf.subarray(0, this.len)
  }
}
