import { describe, expect, it } from 'vitest'
import type { PartInstance, SdkPart } from '../core/types'
import { PACKAGE_FORMAT, type PackageManifest, type PartPackage } from '../core/parts/partPackage'
import { createSdkPart } from '../core/scene/scene'
import { registerPackage } from '../core/parts/partRegistry'
import { checkLayout } from '../core/checkLayout'
import { formatLineGraph, lineGraph } from '../core/flow/lineGraph'
import { robotCarriesOf } from '../core/flow/robotCarries'
import { conveyingSurfaceAt } from '../core/conveyor/conveyorSurface'
import { commitSnap } from '../core/snap/snapCommit'
import { joinPort } from '../core/snap/snapConveyor'
import { findSnap } from '../core/snap/snapFeatures'
import { buildPackage } from './buildPackage'

// The line graph reads which conveyor hands cargo to which from where the shipped parts stand. Every part here is
// seated by the snap engine, as a person or a tool seats it, and the graph must name the join that seat made.

const RIGS = import.meta.glob('../../examples/parts/*/rig.json', { eager: true, import: 'default' }) as Record<string, PackageManifest>
const BEHAVIORS = import.meta.glob('../../examples/parts/*/behavior.ts', { eager: true, query: '?raw', import: 'default' }) as Record<string, string>
function loadPkg(dir: string): PartPackage {
  const manifest = RIGS[`../../examples/parts/${dir}/rig.json`]
  const behavior = BEHAVIORS[`../../examples/parts/${dir}/behavior.ts`]
  if (!manifest || behavior === undefined) throw new Error(`no committed part at examples/parts/${dir}`)
  const pkg = buildPackage(manifest, behavior.replace(/\r\n/g, '\n'))
  registerPackage(pkg)
  return pkg
}
const ROLLER = loadPkg('roller-conveyor')
const TRANSFER = loadPkg('chain-transfer')
const BOX = loadPkg('box')
const SPAWNER = loadPkg('box-spawner')
const DESPAWNER = loadPkg('despawner')
const ROBOT = loadPkg('six-axis-robot')
const BELT = loadPkg('belt-conveyor')

const DECK = 0.75
function roller(id: string, at: [number, number, number], rotationY: number, length: number): SdkPart {
  const p = createSdkPart(ROLLER, id, at, rotationY)
  Object.assign(p.params, { length, width: 0.6, speed: 0.5, standHeight: DECK })
  return p
}
/** `id` dropped where it stands, seated on whatever the snap engine picks among `parts` */
function seat(parts: PartInstance[], id: string): PartInstance[] {
  const mover = parts.find((p) => p.id === id)!
  const c = findSnap(mover, { position: mover.position, rotationY: mover.rotationY }, parts.filter((p) => p.id !== id))
  expect(c, `${id} seats`).not.toBeNull()
  return [...commitSnap(parts, id, c!)]
}
const edges = (parts: readonly PartInstance[]) => lineGraph(parts).joins.map((j) => `${j.from} -> ${j.to} ${j.kind}${j.port ? ` ${j.port}` : ''}`)

describe('lineGraph', () => {
  it('reads a run end to end, in the direction cargo travels, with its start and its end', () => {
    // b is dropped a little past a's front end, c past b's
    let parts: PartInstance[] = [roller('a', [0, DECK, 0], 0, 2), roller('b', [2.05, DECK, 0.02], 0, 2), roller('c', [4.1, DECK, 0], 0, 2)]
    parts = seat(seat(parts, 'b'), 'c')
    const g = lineGraph(parts)
    expect(edges(parts)).toEqual(['a -> b end', 'b -> c end'])
    expect(g.starts).toEqual(['a'])
    expect(g.ends).toEqual(['c'])
    expect(g.dead).toEqual([])
    expect(formatLineGraph(g)[1]).toMatch(/^ {2}a -> b {2}end {2}at \(1, 0\.75, 0\)$/)
  })

  it('tells a merge from a divert by which end stands at the flank', () => {
    const main = roller('main', [0, DECK, 0], 0, 6)
    // yaw +90° points a conveyor's front along -Z: `feed` stands on +Z and discharges into main, `take` stands on
    // -Z with its back (receiving) end at main
    let parts: PartInstance[] = [main, roller('feed', [-1.5, DECK, 1.5], Math.PI / 2, 2), roller('take', [1.5, DECK, -1.5], Math.PI / 2, 2)]
    parts = seat(seat(parts, 'feed'), 'take')
    expect(edges(parts)).toEqual(['feed -> main merge', 'main -> take divert'])
  })

  it('routes a transfer in a bed through its port, and does not also list the lane as a divert off the host', () => {
    const host = roller('host', [0, DECK, 0], 0, 6)
    Object.assign(host.params, { width: 0.9 })
    let parts: PartInstance[] = [host, createSdkPart(TRANSFER, 'xfer', [1, DECK, 0], 0)]
    parts = seat(parts, 'xfer')
    const lane = roller('lane', [9, DECK, 9], 0, 2)
    const c = joinPort(lane, { position: lane.position, rotationY: lane.rotationY }, parts.find((p) => p.id === 'xfer')!, 'side')
    parts = [...commitSnap([...parts, lane], 'lane', c!)]
    expect(edges(parts)).toEqual(['host -> xfer carries', 'xfer -> lane port side'])
    expect(lineGraph(parts).nodes.find((n) => n.id === 'xfer')?.ports).toEqual(['side'])
  })

  it('reports two discharging ends mated to each other, and check-layout warns of it', () => {
    // b is turned round: its front meets a's front
    let parts: PartInstance[] = [roller('a', [0, DECK, 0], 0, 2), roller('b', [2.05, DECK, 0], Math.PI, 2)]
    parts = seat(parts, 'b')
    const g = lineGraph(parts)
    expect(g.joins).toEqual([])
    expect(g.dead.map((d) => `${d.a} ${d.b} ${d.why}`)).toEqual(['a b headOn'])
    const found = checkLayout(parts).filter((f) => f.kind === 'headOn')
    expect(found.map((f) => `${f.partId} ${f.severity}`)).toEqual(['a warning'])
  })

  it('joins a feed to the conveyor it stands over and a sink to the one its volume reaches', () => {
    let parts: PartInstance[] = [roller('a', [0, DECK, 0], 0, 2), roller('b', [2.05, DECK, 0], 0, 2), roller('far', [0, DECK, 5], 0, 2)]
    parts = seat(parts, 'b')
    const feed = createSdkPart(SPAWNER, 'feed', [-0.6, DECK + 0.5, 0], 0)
    // a 0.4 m mouth just past b's front end. Its declared bounds are 2 m and would reach nothing they should not
    // here, so the second sink stands 0.6 m from `far`: inside those bounds, outside its volume.
    const sink = createSdkPart(DESPAWNER, 'sink', [3.25, DECK - 0.3, 0], 0)
    const loose = createSdkPart(DESPAWNER, 'loose', [0, DECK - 0.3, 5.9 + 0.2], 0)
    for (const s of [sink, loose]) Object.assign(s.params, { length: 0.4, width: 0.4, height: 0.6 })
    parts = [...parts, feed, sink, loose]
    const g = lineGraph(parts)
    expect(edges(parts)).toEqual(['a -> b end', 'b -> sink sinks', 'feed -> a feeds'])
    expect(g.nodes.filter((n) => n.role).map((n) => `${n.id} ${n.role}`)).toEqual(['feed feed', 'loose sink', 'sink sink'])
    expect(g.starts).toEqual(['far'])
    expect(g.ends).toEqual(['far'])
    const text = formatLineGraph(g)
    expect(text[0]).toBe('line: 3 conveying part(s), 1 feed(s), 2 sink(s), 3 join(s)')
    expect(text.at(-1)).toBe('  at no conveying part: loose')
  })

  it('gives a sink standing inside one conveyor to that one, not to the neighbour it is also near', () => {
    let parts: PartInstance[] = [roller('a', [0, DECK, 0], 0, 2), roller('b', [2.05, DECK, 0], 0, 2)]
    parts = seat(parts, 'b')
    // a reject bin on a's own deck, 0.05 m short of b
    const bin = createSdkPart(DESPAWNER, 'bin', [0.85, DECK - 0.3, 0], 0)
    Object.assign(bin.params, { length: 0.2, width: 0.2, height: 0.6 })
    expect(edges([...parts, bin])).toEqual(['a -> b end', 'a -> bin sinks'])
  })

  it('gives a sink at the end of a lane to that lane, though a big machine beside it declares bounds that hold it', () => {
    // a machine on a 0.8 m bed whose declared body is 6 m by 4.5 m, as a wrapper's arm and ring make it
    const machine = {
      format: PACKAGE_FORMAT,
      id: 'acme.wrapper',
      name: 'Wrapper',
      behavior: 'definePart({ step(){} })',
      conveyor: { bed: 'straight', surface: 'roller', speedParam: 'speed' },
      params: {
        length: { type: 'number', default: 2, min: 2, max: 2, hidden: true, handle: { kind: 'face', axis: 'x' } },
        width: { type: 'number', default: 0.8, min: 0.8, max: 0.8, hidden: true, handle: { kind: 'face', axis: 'z' } },
        speed: { type: 'number', default: 0.3 },
      },
      geometry: {
        kind: 'rig',
        links: [{ name: 'deck', shape: { kind: 'box', size: [2, 0.05, 0.8] }, offset: [0, -0.025, 0], conveys: true }],
        joints: [],
        bounds: { length: 6, width: 4.5, top: 3, bottom: -0.4 },
      },
    } as unknown as PartPackage
    registerPackage(machine)
    const lane = roller('lane', [0, DECK, 0], 0, 2)
    const sink = createSdkPart(DESPAWNER, 'sink', [1.3, DECK - 0.3, 0], 0)
    Object.assign(sink.params, { length: 0.4, width: 0.4, height: 0.6 })
    const wrapper = createSdkPart(machine, 'wrapper', [3.5, DECK, -2], 0)
    expect(edges([lane, sink, wrapper])).toEqual(['lane -> sink sinks'])
    // with no lane near it, the body that holds it is still where it empties
    expect(edges([sink, wrapper])).toEqual(['wrapper -> sink sinks'])
    // a bin on the machine's tray beside its bed, which also reaches the lane after it, empties the machine
    const next = roller('next', [5.6, DECK, -2], 0, 2)
    const bin = createSdkPart(DESPAWNER, 'bin', [4.55, DECK - 0.3, -1.5], 0)
    Object.assign(bin.params, { length: 0.2, width: 0.2, height: 0.6 })
    expect(edges([wrapper, next, bin])).toEqual(['wrapper -> bin sinks'])
    expect(edges([next, bin])).toEqual(['next -> bin sinks'])
  })

  it('joins a robot to the conveyor under each pick and each place of its jobs', () => {
    // the shipped waypoints: 0 home, 1 pick, 2 place. Job 1 takes at 1 and lets go at 2.
    const robot = createSdkPart(ROBOT, 'robot', [0, 1, 0], 0.4)
    Object.assign(robot.params, { jobs: [[1, 1, 1, 0], [1, 2, 1, 0], [1, 1, 2, 0], [1, 2, 0, 0]], jobNames: 'Transfer' })
    const carries = robotCarriesOf(robot)!
    expect(carries.map((c) => `${c.job} ${c.name}`)).toEqual(['1 Transfer'])
    const { pick, place } = carries[0]!
    expect(Math.hypot(pick[0] - place[0], pick[2] - place[2])).toBeGreaterThan(1)
    // a Move by index stands for its first waypoint
    const indexed = createSdkPart(ROBOT, 'indexed', [0, 1, 0], 0.4)
    Object.assign(indexed.params, { jobs: [[1, 1, 1, 0], [1, 2, 1, 0], [1, 6, 2, 0], [1, 2, 0, 0]] })
    expect(robotCarriesOf(indexed)).toEqual([{ job: 1, pick, place }])
    // a conveyor under each point, its deck a load's height below the grip
    const parts: PartInstance[] = [robot, roller('in', [pick[0], pick[1] - 0.3, pick[2]], 0, 1), roller('out', [place[0], place[1] - 0.3, place[2]], 0, 1)]
    const g = lineGraph(parts)
    expect(edges(parts)).toEqual(['in -> robot picks', 'robot -> out places'])
    expect(g.nodes.find((n) => n.id === 'robot')?.role).toBe('robot')
    expect(g.starts).toEqual(['in'])
    expect(g.ends).toEqual(['out'])
    expect(formatLineGraph(g)[0]).toBe('line: 2 conveying part(s), 0 feed(s), 0 sink(s), 1 robot(s), 2 join(s)')

    // with no jobs the program moves it a waypoint at a time, and nothing says where it carries
    const idle = createSdkPart(ROBOT, 'idle', [0, 1, 0], 0.4)
    expect(robotCarriesOf(idle)).toEqual([])
    expect(formatLineGraph(lineGraph([idle, parts[1]!])).at(-1)).toBe('  at no conveying part: idle')
    expect(robotCarriesOf(parts[1]!)).toBeNull()
  })

  it('joins a robot to a sloped belt by the deck under its pick, not by the raised end of the belt', () => {
    const robot = createSdkPart(ROBOT, 'robot', [0, 1, 0], 0.4)
    Object.assign(robot.params, { jobs: [[1, 1, 1, 0], [1, 2, 1, 0], [1, 1, 2, 0], [1, 2, 0, 0]] })
    const { pick } = robotCarriesOf(robot)![0]!
    // a belt that runs level 0.3 m, then declines 20 deg for 1.2 m, its low end under the pick
    const belt = createSdkPart(BELT, 'in', [pick[0] - 1.35, pick[1], pick[2]], 0)
    Object.assign(belt.params, { segments: [[0.3, 0], [1.2, -20]], width: 0.6 })
    const under = conveyingSurfaceAt(belt, pick[0], pick[2])!
    belt.position = [belt.position[0], belt.position[1] + pick[1] - 0.3 - under.y, belt.position[2]]
    // the raised end stands above the grip, so the belt's highest point is no guide to what is under the pick
    expect(conveyingSurfaceAt(belt, belt.position[0] + 0.1, pick[2])!.y).toBeGreaterThan(pick[1])
    expect(edges([robot, belt])).toEqual(['in -> robot picks'])
  })

  it('leaves out a conveyor that stands apart, and a part that conveys nothing', () => {
    const parts: PartInstance[] = [roller('a', [0, DECK, 0], 0, 2), roller('far', [0, DECK, 5], 0, 2), createSdkPart(BOX, 'box', [0, 1, 0], 0)]
    const g = lineGraph(parts)
    expect(g.nodes.map((n) => n.id)).toEqual(['a', 'far'])
    expect(g.joins).toEqual([])
    expect(g.starts).toEqual(['a', 'far'])
  })
})
