// Which POUs hold diagrams and which language each row opens.
//
// The PLC panel's organizer draws these as its language tags, and opening a POU reads them to decide which face of
// the program to open (StEditor `onChipClick`): the language belongs to the POU, not to the panel, the way a vendor
// tool opens a routine in the language it was written in. Kept out of the component so it can be tested without one.
import type { Controller } from '../../core/controller'
import { controllerFor, extractController } from '../../plc/controller'
import { readDiagramMarks } from '../../plc/diagrams'
import { readLadder } from '../../plc/ladder/ladderRungs'
import type { StBlock } from '../../plc'
import { blockStarts } from './stReveal'

type DiagramKind = 'sfc' | 'fbd'

export interface LadderMarks {
  diagrams?: ReadonlyMap<number, DiagramKind>
  /** blocks holding at least one `LADDER ... END_LADDER` section */
  has: ReadonlySet<number>
  /** blocks whose whole body is one section, so the block is a ladder diagram (`LdSection.whole`) */
  whole: ReadonlySet<number>
}

/** A program with no diagrams. Share the common case so it compares equal by identity. */
export const NO_LADDER: LadderMarks = { has: new Set(), whole: new Set() }

/**
 * The ladder marks of `source`, by index into `blocks`.
 *
 * A section belongs to the last block that starts at or before it (`blockStarts` is in source order), which is the
 * POU whose body holds it.
 *
 * Not cheap: it lexes and parses the whole program (6.5 ms on the demo program against 0.54 for the block split it
 * runs beside, measured). Run it after typing pauses. The opening words are legal identifiers, so the parse decides.
 */
export function ladderMarks(source: string, blocks: StBlock[]): LadderMarks {
  if (!/\b(?:LADDER|INITIAL_STEP|FBD)\b/i.test(source)) return NO_LADDER
  const found = readDiagramMarks(source)
  if (!(found.ladder.length || found.sfc.length || found.fbd.length)) return NO_LADDER
  const starts = blockStarts(source, blocks)
  const has = new Set<number>()
  const whole = new Set<number>()
  const diagrams = new Map<number, DiagramKind>()
  const indexAt = (offset: number): number => {
    for (let i = starts.length - 1; i >= 0; i--) if (starts[i]! <= offset) return i
    return -1
  }
  for (const start of found.sfc) diagrams.set(indexAt(start), 'sfc')
  for (const start of found.fbd) diagrams.set(indexAt(start), 'fbd')
  for (const s of found.ladder) {
    const at = indexAt(s.start)
    if (at < 0) continue
    has.add(at)
    if (s.whole) whole.add(at)
  }
  return { has, whole, diagrams }
}

export function diagramOf(source: string, blocks: StBlock[], i: number): DiagramKind | null {
  return ladderMarks(source, blocks).diagrams?.get(i) ?? null
}

/**
 * True when some POU holds a LADDER section beside Structured Text. That is the one POU with two faces, so it is the
 * only case the panel's Text/Ladder switch is for: every other POU is one language, and its row opens it in that one.
 */
export function mixesLanguages(marks: LadderMarks): boolean {
  for (const i of marks.has) if (!marks.whole.has(i)) return true
  return false
}

/**
 * The ladder section block `i` is, as its index among `readLadder(source)` (what the Ladder view reveals), or null when
 * the block is not a ladder POU - including one that holds a section among statements, which opens as text so the
 * statements around the section stay on screen. Parses, so it is for a click or a load, never a keystroke.
 */
export function ladderRoutineOf(source: string, blocks: StBlock[], i: number): number | null {
  const starts = blockStarts(source, blocks)
  const from = starts[i]
  if (from === undefined) return null
  const to = starts[i + 1] ?? source.length
  const routine = readLadder(source).findIndex((r) => r.whole && r.start >= from && r.start < to)
  return routine >= 0 ? routine : null
}

/**
 * The face the PLC panel opens a program on. The POU is the PROGRAM the controller runs first, when this code has it,
 * else the first block. `routine` selects a ladder section and `block` a chart or block diagram.
 *
 * The controller is the one the program runs from: its stored table; else the CONFIGURATION its text declares; else
 * the default table (`controllerFor`: MainTask running every PROGRAM in order), which is what the organizer shows and
 * the engine runs. Read off the stored table alone, a program that arrives without one (an imported .st file) would
 * open on its first block, which is a FUNCTION_BLOCK whenever the blocks are written before the program that calls them.
 */
export function openingFace(source: string, blocks: StBlock[], controller: Controller | null): { ladder: boolean; routine: number | null; diagram?: DiagramKind; block?: number } {
  const runs = controller ?? extractController(source)?.controller ?? controllerFor(source, null, 10)
  const main = runs?.programs[0]?.type?.toUpperCase()
  const found = main === undefined ? -1 : blocks.findIndex((b) => b.kind === 'programPou' && b.name.toUpperCase() === main)
  const block = found >= 0 ? found : 0
  const diagram = diagramOf(source, blocks, block)
  if (diagram) return { ladder: false, routine: null, diagram, block }
  const routine = ladderRoutineOf(source, blocks, block)
  return { ladder: routine !== null, routine }
}

/** True when both mark the same blocks: a recompute that found no change can then keep the old object, so a quiet
 *  period of typing does not re-render the strip. */
export function sameLadderMarks(a: LadderMarks, b: LadderMarks): boolean {
  if ((a.diagrams?.size ?? 0) !== (b.diagrams?.size ?? 0)) return false
  for (const [index, kind] of a.diagrams ?? []) if (b.diagrams?.get(index) !== kind) return false
  return sameSet(a.has, b.has) && sameSet(a.whole, b.whole)
}

function sameSet(a: ReadonlySet<number>, b: ReadonlySet<number>): boolean {
  if (a.size !== b.size) return false
  for (const v of a) if (!b.has(v)) return false
  return true
}
