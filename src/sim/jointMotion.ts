/** One bounded step with an exact final sample, shared with ctx.approach. */
export function approach(current: number, target: number, maxDelta: number): number {
  if (!Number.isFinite(current) || !Number.isFinite(target) || !Number.isFinite(maxDelta)) return current
  const step = Math.abs(maxDelta)
  const d = target - current
  if (d > step) return current + step
  if (d < -step) return current - step
  return target
}

/** Per-instance actuator positions in command units. A second command in the
 * same tick replans from the tick's start, including init followed by react. */
export class JointMotion {
  private tick = 0
  private moving = 0
  private rows?: Float64Array

  constructor(private readonly names: readonly string[]) {}

  begin(): void {
    this.tick++
    this.moving = 0
  }

  get needsTick(): boolean { return this.moving > 0 }

  move(name: string, target: number, maxDelta: number, initial: number, scale: number,
    command: (name: string, value: number) => void): void {
    const index = this.names.indexOf(name)
    if (index < 0 || !Number.isFinite(target) || !Number.isFinite(maxDelta) ||
        !Number.isFinite(initial) || !Number.isFinite(scale)) return
    const rows = this.rows ??= new Float64Array(this.names.length * 4).fill(NaN)
    const at = index * 4
    const last = rows[at]!
    const repeated = rows[at + 2] === this.tick
    const start = repeated ? rows[at + 1]! : Number.isNaN(last) ? initial : last
    const next = approach(start, target, maxDelta)
    const value = next * scale
    if (!Number.isFinite(value)) return
    if (repeated) this.moving -= rows[at + 3]!
    rows[at] = next
    rows[at + 1] = start
    rows[at + 2] = this.tick
    rows[at + 3] = next !== target && next !== start ? 1 : 0
    this.moving += rows[at + 3]!
    command(name, value)
  }
}
