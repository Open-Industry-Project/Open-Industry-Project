/** Compression along the link's local Y axis. The contact point stays fixed. */
export interface SquashChannel {
  signal: string
  frac: number
  anchorY: number
}

/** A suction cup settles about 95% in 0.15 simulated seconds. */
export function squashWeight(dt: number): number {
  return 1 - Math.exp(-dt / 0.05)
}

export function advanceSquash(value: number, target: number, weight: number): number {
  const next = value + (target - value) * weight
  return Math.abs(target - next) < 1e-3 ? target : next
}

/** A commanded change in simulation time. The initial value includes any
 * compression left over from the preceding movement. */
export interface SquashEdge {
  time: number
  from: number
  target: 0 | 1
}

export type SquashEdges = Record<string, SquashEdge>

export function squashAt(edge: SquashEdge, time: number): number {
  return advanceSquash(edge.from, edge.target, squashWeight(Math.max(0, time - edge.time)))
}

/** Reuse the published table until a signal changes. A browser may miss both
 * ends of a short pulse, so a release also records its starting compression. */
export function squashEdges(previous: SquashEdges, lamps: Record<string, boolean>, time: number): SquashEdges {
  let result = previous
  const change = (name: string, target: 0 | 1) => {
    if (result === previous) result = Object.assign(Object.create(null) as SquashEdges, previous)
    const edge = Object.hasOwn(previous, name) ? previous[name] : undefined
    result[name] = { time, from: edge ? squashAt(edge, time) : 0, target }
  }
  for (const name in lamps) {
    if (lamps[name] === true && (!Object.hasOwn(previous, name) || !previous[name]!.target)) change(name, 1)
  }
  for (const name in previous) {
    const edge = previous[name]!
    if (edge.target && lamps[name] !== true) change(name, 0)
    if (!edge.target && !Object.hasOwn(lamps, name) && time - edge.time > .35) {
      if (result === previous) result = Object.assign(Object.create(null) as SquashEdges, previous)
      delete result[name]
    }
  }
  return result
}
