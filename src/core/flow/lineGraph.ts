// The line as a graph: which conveying part hands cargo to which, read from where the parts stand.
//
// Nothing is stored. A join is found by asking the snap engine where a conveyor would seat against its neighbour
// from its own pose: an answer that leaves it where it is means the two are mated, and the answer's join label
// says which end met which socket (an end, a flank, a named port). Which way cargo crosses comes from the end's
// own rule (a conveyor discharges at one end) and a port's `flow`. So the graph agrees with the guards and seams
// the same scene derives, and a part placed by coordinates is in it only when the coordinates are a seat.
//
// It is a set of facts for a reader that wants the line's shape (an agent, check-layout, a guide). It says what the
// geometry offers, not what the program does: a divert is listed whether or not anything pushes cargo down it.

import { isConveyorLike, partFootprint, toLocalXZ } from '../parts/partGeometry'
import { partLocalPorts, partPortsOf } from '../parts/partPorts'
import { isOutputEnd, snapConveyor, snapPorts } from '../snap/snapConveyor'
import type { SnapCandidate } from '../snap/snapFeatures'
import type { PartInstance } from '../types'

/** a conveyor the snap would move less than this (m), and turn less than MATED_TURN (rad), is mated */
export const MATED_MOVE = 0.005
export const MATED_TURN = 0.01

/** does the snap's answer leave `part` where it stands */
export function staysPut(part: PartInstance, c: SnapCandidate): boolean {
  const move = Math.hypot(c.pose.position[0] - part.position[0], c.pose.position[1] - part.position[1], c.pose.position[2] - part.position[2])
  const d = (c.pose.rotationY - part.rotationY) % (2 * Math.PI)
  const turn = Math.abs(d > Math.PI ? d - 2 * Math.PI : d < -Math.PI ? d + 2 * Math.PI : d)
  return move <= MATED_MOVE && turn <= MATED_TURN
}

export interface LineNode {
  id: string
  name?: string
  packageId: string
  /** the ports the part declares, by name */
  ports?: string[]
}

/**
 * - `end`: one conveyor's discharging end onto the next one's receiving end
 * - `merge`: a discharging end onto another's flank
 * - `divert`: a receiving end at another's flank, which takes what is pushed or turned off that conveyor
 * - `port`: an end on a part's named port
 * - `carries`: a conveyor and the ported part seated in its bed (a transfer), which takes cargo off it or puts it on
 */
export type LineJoinKind = 'end' | 'merge' | 'divert' | 'port' | 'carries'

export interface LineJoin {
  /** cargo travels from this part */
  from: string
  /** to this one */
  to: string
  kind: LineJoinKind
  /** the port's name, on a `port` join */
  port?: string
  /** where they meet, in world space (m) */
  at: [number, number, number]
}

/** Two mated ends that cannot pass cargo: both discharge (`headOn`) or both receive (`apart`). */
export interface LineDeadJoin {
  a: string
  b: string
  why: 'headOn' | 'apart'
  at: [number, number, number]
}

export interface LineGraph {
  nodes: LineNode[]
  joins: LineJoin[]
  dead: LineDeadJoin[]
  /** nodes nothing hands cargo to: where a feed belongs */
  starts: string[]
  /** nodes that hand cargo to nothing: where a sink belongs */
  ends: string[]
}

interface Placed {
  part: PartInstance
  conveyor: boolean
  ported: boolean
  x: number
  z: number
  /** plan radius about the origin that holds the footprint (m) */
  r: number
}

function placed(part: PartInstance): Placed | null {
  if (part.type !== 'part') return null
  try {
    const conveyor = isConveyorLike(part)
    const ported = partLocalPorts(part).length > 0
    if (!conveyor && !ported) return null
    const fp = partFootprint(part)
    const r = fp ? Math.hypot(Math.abs(fp.cx ?? 0) + fp.hx, Math.abs(fp.cz ?? 0) + fp.hz) : 0
    return { part, conveyor, ported, x: part.position[0], z: part.position[2], r }
  } catch {
    // a part whose package does not resolve is not in the graph
    return null
  }
}

/** does `part`'s origin stand inside `host`'s footprint in plan, within 0.2 m of its height */
function standsIn(part: PartInstance, host: PartInstance): boolean {
  const fp = partFootprint(host)
  if (!fp || Math.abs(part.position[1] - host.position[1]) > 0.2) return false
  const l = toLocalXZ(host, part.position[0], part.position[2])
  return Math.abs(l.x - (fp.cx ?? 0)) <= fp.hx && Math.abs(l.z - (fp.cz ?? 0)) <= fp.hz
}

const r3 = (v: number): number => Math.round(v * 1000) / 1000 || 0

/** `<mover end> -> <socket kind>:<socket name>`, taken apart */
function readJoin(label: string | undefined): { end: 'front' | 'back'; socket: 'end' | 'flank' | 'port'; name: string } | null {
  const m = /^(front|back) -> (end|flank|port):(.+)$/.exec(label ?? '')
  return m ? { end: m[1] as 'front' | 'back', socket: m[2] as 'end' | 'flank' | 'port', name: m[3]! } : null
}

/** The line's graph for these parts. Parts that neither convey nor declare a port are left out. */
export function lineGraph(parts: readonly PartInstance[]): LineGraph {
  const all: Placed[] = []
  for (const p of parts) {
    const n = placed(p)
    if (n) all.push(n)
  }
  const joins = new Map<string, LineJoin>()
  const dead = new Map<string, LineDeadJoin>()
  const add = (j: LineJoin): void => {
    const key = `${j.from}\u0000${j.to}\u0000${j.kind}\u0000${j.port ?? ''}`
    if (!joins.has(key)) joins.set(key, j)
  }

  for (const a of all) {
    if (!a.conveyor) continue
    const p = a.part
    const pose = { position: [p.position[0], p.position[1], p.position[2]] as [number, number, number], rotationY: p.rotationY }
    // the mover ends a port took: a flank join at the same end is that same join seen from the host
    const onPort = new Set<string>()
    const flank: { b: Placed; end: 'front' | 'back'; at: [number, number, number] }[] = []
    for (const b of all) {
      // 0.5 m: an end stands off a flank by a frame wall, and a port by its `frame`
      if (a === b || Math.hypot(a.x - b.x, a.z - b.z) > a.r + b.r + 0.5) continue
      let viaPort: SnapCandidate | null = null
      let viaBed: SnapCandidate | null = null
      try {
        if (b.ported) viaPort = snapPorts(p, pose, b.part)
        if (b.conveyor) viaBed = snapConveyor(p, pose, b.part)
      } catch {
        continue
      }
      if (viaPort && staysPut(p, viaPort)) {
        const j = readJoin(viaPort.join)
        const port = j ? partPortsOf(b.part).find((w) => w.name === j.name) : undefined
        if (j && port) {
          onPort.add(j.end)
          // a port that takes cargo either way is read from the end that met it
          const out = port.flow === 'both' ? !isOutputEnd(p, j.end) : port.flow === 'out'
          add({ from: out ? b.part.id : p.id, to: out ? p.id : b.part.id, kind: 'port', port: port.name, at: [r3(port.x), r3(port.y), r3(port.z)] })
          continue
        }
      }
      if (!viaBed || viaBed.override || !staysPut(p, viaBed)) continue
      const j = readJoin(viaBed.join)
      if (!j) continue
      const at: [number, number, number] = [r3(viaBed.junction.x), r3(viaBed.junction.y), r3(viaBed.junction.z)]
      if (j.socket === 'flank') {
        flank.push({ b, end: j.end, at })
        continue
      }
      const mine = isOutputEnd(p, j.end)
      const theirs = isOutputEnd(b.part, j.name as 'front' | 'back')
      if (mine !== theirs) add({ from: mine ? p.id : b.part.id, to: mine ? b.part.id : p.id, kind: 'end', at })
      else {
        const [x, y] = p.id < b.part.id ? [p.id, b.part.id] : [b.part.id, p.id]
        dead.set(`${x}\u0000${y}`, { a: x, b: y, why: mine ? 'headOn' : 'apart', at })
      }
    }
    for (const f of flank) {
      if (onPort.has(f.end)) continue
      if (isOutputEnd(p, f.end)) add({ from: p.id, to: f.b.part.id, kind: 'merge', at: f.at })
      else add({ from: f.b.part.id, to: p.id, kind: 'divert', at: f.at })
    }
  }

  // a ported part seated in a conveyor's bed: the conveyor carries cargo onto it, or takes cargo off it
  for (const n of all) {
    if (!n.ported || n.conveyor) continue
    const host = all.find((h) => h.conveyor && standsIn(n.part, h.part))
    if (!host) continue
    const flows = new Set(partLocalPorts(n.part).map((q) => q.flow))
    const at: [number, number, number] = [r3(n.part.position[0]), r3(n.part.position[1]), r3(n.part.position[2])]
    if (flows.has('out') || flows.has('both')) add({ from: host.part.id, to: n.part.id, kind: 'carries', at })
    if (flows.has('in')) add({ from: n.part.id, to: host.part.id, kind: 'carries', at })
  }

  const list = [...joins.values()].sort((x, y) => x.from.localeCompare(y.from) || x.to.localeCompare(y.to) || x.kind.localeCompare(y.kind))
  const fed = new Set(list.map((j) => j.to))
  const feeds = new Set(list.map((j) => j.from))
  const nodes = all
    .map((n): LineNode => {
      const p = n.part as PartInstance & { packageId: string }
      const ports = partLocalPorts(p).map((q) => q.name)
      return { id: p.id, ...(typeof p.name === 'string' && p.name !== '' ? { name: p.name } : {}), packageId: p.packageId, ...(ports.length > 0 ? { ports } : {}) }
    })
    .sort((x, y) => x.id.localeCompare(y.id))
  return {
    nodes,
    joins: list,
    dead: [...dead.values()].sort((x, y) => x.a.localeCompare(y.a) || x.b.localeCompare(y.b)),
    starts: nodes.filter((n) => !fed.has(n.id)).map((n) => n.id),
    ends: nodes.filter((n) => !feeds.has(n.id)).map((n) => n.id),
  }
}

/** The graph as lines of text, one join a line. */
export function formatLineGraph(g: LineGraph): string[] {
  const out = [`line: ${g.nodes.length} conveying part(s), ${g.joins.length} join(s)`]
  for (const j of g.joins) out.push(`  ${j.from} -> ${j.to}  ${j.kind}${j.port ? ` ${j.port}` : ''}  at (${j.at.join(', ')})`)
  for (const d of g.dead) out.push(`  ${d.a} | ${d.b}  ${d.why === 'headOn' ? 'both discharge here' : 'both receive here'}  at (${d.at.join(', ')})`)
  if (g.nodes.length > 0) {
    out.push(`  nothing feeds: ${g.starts.join(', ') || '(none)'}`)
    out.push(`  feeds nothing: ${g.ends.join(', ') || '(none)'}`)
  }
  return out
}
