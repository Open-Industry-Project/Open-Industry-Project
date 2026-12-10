// A conveying part tried alone (check-part's `trial` notes): a case, then a pallet, is set on its largest fixed deck
// and the part runs for a few seconds with nothing around it. What the cargo did is reported as facts with numbers,
// never as a problem: a part alone has no neighbour to hand cargo to, and some parts wait for a signal.
//
// Each load runs with nothing wired first. When the cargo does not move, it runs again once per BOOL signal the
// program would drive, with that one signal wired and held TRUE, so a part that waits for a run command still shows
// what it does. One at a time, because signals held together can cancel (run with reverse, run with stop). A small
// program holds the signal, not a test input: a part that asks `ctx.tagDriven` answers only to a program's output.

import { formatFlowFact } from '../../core/flow/flowFacts'
import { partFootprint } from '../../core/parts/partGeometry'
import type { PartPackage } from '../../core/parts/partPackage'
import { registerPackage, withProbePackage } from '../../core/parts/partRegistry'
import { resolvePartParams } from '../../core/parts/partScript'
import { PROJECT_VERSION, type ProjectJSON } from '../../core/project/project'
import { cargoRows, type CargoRow } from '../../core/project/projectProbe'
import { restDecks } from '../../core/rig/rigDecks'
import { qApply, type RigParams } from '../../core/rig/rigPose'
import { rigSolids } from '../../core/rig/rigSolids'
import { createSdkPart } from '../../core/scene/scene'
import { SCENE_VERSION } from '../../core/types'
import { runProjectTest } from './projectTestRunner'

/** how long a trial runs, s */
const SECONDS = 5
/** when the load is taken to have come to rest on the deck, s */
const SETTLE = 0.5
/** the load is set down this far above the deck top, m */
const DROP = 0.002
/** the deck stands at least this far above the floor, so a load on it is not also on the floor, m */
const CLEAR = 0.5
/** plan travel under this is standing still, m */
const MOVED = 0.05
/** a load this close to a solid still fits beside it, m */
const SLACK = 0.002

export interface PartTrialNote {
  kind: 'trial'
  text: string
}

let trials = 0

/** the bottom of a part's footprint at default params, in its own frame (m) */
function partFootprintOf(pkg: PartPackage): number {
  return withProbePackage(pkg, (probe) => partFootprint(createSdkPart(probe, 'size', [0, 0, 0])).y0)
}

const r3 = (v: number): number => Math.round(v * 1000) / 1000
const mm = (v: number): number => Math.round(v * 1000)

/**
 * Try `pkg` alone. `cargo` are the loads to set on it, in order (the app's case and pallet). Returns no note for a
 * part with no fixed level deck: there is nowhere to set a load down.
 */
export function trialPart(Jolt: Parameters<typeof runProjectTest>[0], pkg: PartPackage, cargo: readonly { name: string; pkg: PartPackage }[]): PartTrialNote[] {
  const geo = pkg.geometry
  if (geo.kind !== 'rig') return []
  const defaults = resolvePartParams(pkg.params, {}) as unknown as RigParams
  const decks = restDecks(geo, defaults)
  if (decks.length === 0) return []
  const area = (d: (typeof decks)[number]): number => (d.box.max[0] - d.box.min[0]) * (d.box.max[2] - d.box.min[2])
  const deck = decks.reduce((a, b) => (area(b) > area(a) ? b : a))
  const top = deck.box.max[1]
  const centre: [number, number] = [(deck.box.min[0] + deck.box.max[0]) / 2, (deck.box.min[2] + deck.box.max[2]) / 2]
  const half: [number, number] = [(deck.box.max[0] - deck.box.min[0]) / 2, (deck.box.max[2] - deck.box.min[2]) / 2]
  // the part under an id of its own, so the copy tried is never the one a scene runs
  const tried: PartPackage = { ...pkg, id: `__trial.${++trials}` }
  // The part's fixed solids as boxes along its axes, to tell a load that does not fit between them (guides, an
  // arch) from one the part fails to carry. The moving copies of a posable row are left out.
  const solids = rigSolids(geo, defaults, defaults as unknown as Record<string, unknown>)
    .filter((b) => !b.posable)
    .map((b) => {
      const axes = [qApply(b.quat, [b.he[0], 0, 0]), qApply(b.quat, [0, b.he[1], 0]), qApply(b.quat, [0, 0, b.he[2]])]
      const half = [0, 1, 2].map((i) => Math.abs(axes[0]![i]!) + Math.abs(axes[1]![i]!) + Math.abs(axes[2]![i]!))
      return { link: b.link, min: b.pos.map((v, i) => v - half[i]!), max: b.pos.map((v, i) => v + half[i]!) }
    })
  /** the solids a load of this plan size and height stands in when set on the deck centre, by link */
  const inTheWay = (hx: number, hz: number, height: number): string[] => {
    const lo = [centre[0] - hx + SLACK, top + 0.005, centre[1] - hz + SLACK]
    const hi = [centre[0] + hx - SLACK, top + height, centre[1] + hz - SLACK]
    return [...new Set(solids.filter((b) => [0, 1, 2].every((i) => b.min[i]! < hi[i]! && b.max[i]! > lo[i]!)).map((b) => b.link))]
  }
  const signals = Object.entries(pkg.params ?? {}).flatMap(([key, s]) => (s.type === 'tag' && s.dir === 'in' && (s.stType === undefined || s.stType === 'BOOL') ? [key] : []))
  // The part stands on the floor, raised further when that leaves its deck near the floor (a deck-top origin with
  // drawn legs). Positions are reported in the part's own frame.
  let lift = Math.max(0, CLEAR - top)
  try {
    lift = Math.max(lift, -partFootprintOf(pkg))
  } catch {
    // no footprint: the deck clearance alone
  }
  const notes: PartTrialNote[] = []
  const say = (text: string): void => void notes.push({ kind: 'trial', text })

  for (const load of cargo) {
    try {
      registerPackage(load.pkg, true)
      const fp = partFootprint(createSdkPart(load.pkg, 'size', [0, 0, 0]))
      // set down square to the deck, turned a quarter when only that way fits
      const fits = (hx: number, hz: number): boolean => hx <= half[0] + 0.02 && hz <= half[1] + 0.02
      const ways = ([[0, fp.hx, fp.hz], [Math.PI / 2, fp.hz, fp.hx]] as const).filter(([, hx, hz]) => fits(hx, hz))
      if (ways.length === 0) {
        say(`a ${load.name} (${r3(fp.hx * 2)} x ${r3(fp.hz * 2)} m) does not fit the deck "${deck.name}" (${r3(half[0] * 2)} x ${r3(half[1] * 2)} m), so it was not tried`)
        continue
      }
      const height = fp.y1 - fp.y0
      const clear = ways.find(([, hx, hz]) => inTheWay(hx, hz, height).length === 0)
      if (!clear) {
        const [, hx, hz] = ways[0]!
        const links = inTheWay(hx, hz, height)
        const named = `${links.slice(0, 4).map((l) => `"${l}"`).join(', ')}${links.length > 4 ? ` and ${links.length - 4} more` : ''}`
        say(`a ${load.name} (${r3(fp.hx * 2)} x ${r3(fp.hz * 2)} x ${r3(height)} m) does not fit on the deck "${deck.name}": set on its centre it stands in ${named}, so it was not tried. Try the load the part is made for with --load <length>x<width>x<height>`)
        continue
      }
      const turn = clear[0]
      const once = (held: readonly string[]): { text: string; moved: boolean } => {
        const part = createSdkPart(tried, 'part', [0, lift, 0])
        const tags = held.map((key, i) => {
          const tag = `Trial${i}` // i18n-ok: a tag name
          part.params[key] = tag
          return tag
        })
        // i18n-ok: IEC program text
        const stProgram = tags.length === 0 ? undefined : ['PROGRAM Main', 'VAR_OUTPUT', ...tags.map((t) => `  ${t} : BOOL;`), 'END_VAR', ...tags.map((t) => `${t} := TRUE;`), 'END_PROGRAM'].join(String.fromCharCode(10))
        const item = createSdkPart(load.pkg, 'load', [centre[0], lift + top - fp.y0 + DROP, centre[1]], turn)
        const project: ProjectJSON = { version: PROJECT_VERSION, name: 'trial', scene: { version: SCENE_VERSION, parts: [part, item] }, packages: [tried], ...(stProgram ? { stProgram } : {}) }
        let rest: CargoRow | null = null
        let last: CargoRow | null = null
        let lowest = Infinity
        let touching: readonly string[] = []
        const outcome = runProjectTest(
          Jolt,
          project,
          { duration: SECONDS, checks: [] },
          {
            onFrame: (frame, extras) => {
              const found = cargoRows(frame).find((r) => r.part === 'load')
              if (!found) return
              const row: CargoRow = { ...found, pos: [found.pos[0], r3(found.pos[1] - lift), found.pos[2]] }
              if (!rest && frame.simTime + 1e-9 >= SETTLE) rest = row
              last = row
              lowest = Math.min(lowest, row.pos[1])
              if (frame.simTime + 1e-9 >= SECONDS - 2 / 60) touching = extras.contacts?.().get(row.id) ?? touching
            },
          },
        )
        return describe(rest, last, lowest, touching, outcome.facts.map((f) => formatFlowFact({ ...f, at: [f.at[0], r3(f.at[1] - lift), f.at[2]] })))
      }
      /** what one run showed, in words */
      const describe = (rest: CargoRow | null, last: CargoRow | null, lowest: number, touching: readonly string[], facts: string[]): { text: string; moved: boolean } => {
        if (!rest || !last) return { text: 'was gone before it came to rest', moved: true }
        const bottom = (y: number): number => y + fp.y0
        const gap = bottom(rest.pos[1]) - top
        const seat = Math.abs(gap) <= 0.003 ? `rested on the deck top (y = ${r3(top)})` : gap < 0 ? `sank ${mm(-gap)} mm into the deck top (y = ${r3(top)})` : `rested ${mm(gap)} mm above the deck top (y = ${r3(top)})`
        // travel from where it was set down
        const dx = last.pos[0] - centre[0]
        const dz = last.pos[2] - centre[1]
        const dist = Math.hypot(dx, dz)
        const moved = dist > MOVED
        const toward = Math.abs(dx) >= Math.abs(dz) ? (dx > 0 ? '+X' : '-X') : dz > 0 ? '+Z' : '-Z'
        const travel = moved ? `moved ${r3(dist)} m toward ${toward} in ${SECONDS} s` : 'did not move'
        const onDeck = Math.abs(last.pos[0] - centre[0]) <= half[0] && Math.abs(last.pos[2] - centre[1]) <= half[1]
        const through = onDeck && bottom(lowest) < top - 0.05
        const others = touching.filter((t) => t !== `part (${deck.name})`)
        const end = through
          ? `went ${mm(top - bottom(lowest))} mm down through the deck`
          : onDeck
            ? `ended on the deck at [${last.pos.join(', ')}]`
            : `ended off the deck at [${last.pos.join(', ')}]${touching.includes('floor') ? ', on the floor' : ''}`
        const tilt = last.tiltDeg >= 5 ? `, tilted ${last.tiltDeg} deg` : ''
        const also = others.length > 0 && onDeck ? `, touching ${others.join(', ')}` : ''
        return { text: `${seat}, ${travel}, ${end}${tilt}${also}${facts.length > 0 ? `. Flow facts: ${facts.join('; ')}` : ''}`, moved }
      }

      const plain = once([])
      say(`a ${load.name} set on the deck "${deck.name}" with nothing wired ${plain.text}`)
      if (!plain.moved && signals.length > 0) {
        const moving = signals.map((key) => ({ key, run: once([key]) })).filter((x) => x.run.moved)
        for (const x of moving) say(`a ${load.name} set on the deck "${deck.name}" with ${x.key} held TRUE ${x.run.text}`)
        if (moving.length === 0) say(`a ${load.name} set on the deck "${deck.name}" did not move with any one of ${signals.join(', ')} held TRUE either: the part may need more than one signal, or a program`)
      }
    } catch (e) {
      say(`a ${load.name} could not be tried: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return notes
}
