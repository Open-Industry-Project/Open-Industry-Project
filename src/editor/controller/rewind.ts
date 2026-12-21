// "Resume from here": the running world goes back to a verified step of its recording, and the editor's run state
// (the attached program, the run's own cargo, pins, forces and the recording) goes back with it. The document does not:
// an edit made after the step stays, and is sent to the world again.

import { isCargoPart } from '../../core/frame'
import { defineMessages, t } from '../../core/i18n'
import type { PartInstance } from '../../core/types'
import type { SimClient } from '../../sim/client'
import type { EditorController } from '../controller'
import * as dragOps from './drag'
import { dropCarried } from './pilot'
import { rebindProgram, restoreProgram, saveProgram, syncScanPeriod } from './program'

const M = defineMessages('rewind', {
  failed: 'Could not resume from this step',
  why: 'The simulation could not reproduce the recorded state, so it stays where it was.',
})

type To = Parameters<SimClient['onRewound']>[0]

const ownedByRun = (ec: EditorController, p: PartInstance) => ec.runPromotedBoxes.has(p.id) && isCargoPart(p)

/** Only the Rust world goes back. The JavaScript part host keeps private state it cannot copy. */
export function rewindable(ec: EditorController): boolean {
  const kind = ec.sim.stepStats?.runtime?.kind
  return ec.store.getState().running && !!kind && kind !== 'compatibility'
}

/** Whether the inspected step can become the running simulation's present. */
export function canResume(ec: EditorController): boolean {
  const { state, branch, busy } = ec.recording.review
  const s = ec.store.getState()
  return rewindable(ec) && s.paused && !s.liveFollowing && !branch && !busy && !!state?.verified && state.step > 0
}

export async function resumeFromStep(ec: EditorController): Promise<boolean> {
  if (!canResume(ec)) return false
  const { state, check } = ec.recording.review
  const problem = await rewindTo(ec, state!.step, check)
  if (problem !== null) {
    console.warn('[sim] rewind refused:', problem)
    ec.store.showSaveNotice(t(M.failed), t(M.why))
  }
  return problem === null
}

/** Take the paused run back to `step`. The world compares itself with the recorded hashes on the way, and with `check`
 *  at the step. Resolves to null, or to why the run stays where it was. */
export async function rewindTo(ec: EditorController, step: number, check?: { world?: number; plc?: number | null }): Promise<string | null> {
  const s = ec.store.getState()
  if (!s.running || !s.paused) return 'Pause the simulation first'
  if (s.liveFollowing) return 'The editor is following a shared run, which only its host can take back'
  if (!rewindable(ec)) return 'A project with JavaScript parts or an external controller module cannot go back to an earlier step'
  if (ec.drag) dragOps.cancelActiveDrag(ec)
  if (ec.reposition) ec.cancelReposition()
  if (ec.store.getState().mode === 'placing') ec.store.cancelPlacing()
  dropCarried(ec.pilot, ec)
  saveProgram(ec.program, ec.sim)
  const run = ec.store.getState().scene.parts.filter(p => ownedByRun(ec, p)).map(p => p.id)
  const done = await ec.sim.rewind(step, check, run)
  if (!done) return 'The run ended first'
  return done.accepted ? null : done.reason
}

/** The world is at the step. Called before its first frame. */
export function rewound(ec: EditorController, to: To, sync: () => void): void {
  // Nothing may read the frame of the state that was left.
  ec.lastFrame = null
  ec.liveCargo.clear()
  ec.pilot.carry = null
  ec.frozenCargo.clear()
  for (const id of to.frozen) ec.frozenCargo.add(id)
  restoreProgram(ec.program, ec, to.programs)

  const { scene, selectedIds } = ec.store.getState()
  const live = new Map(to.cargo.map(c => [c.id, c.part]))
  const kept = scene.parts.filter(p => !ownedByRun(ec, p) || live.has(p.id)).map(p => live.get(p.id) ?? p)
  const ids = new Set(kept.map(p => p.id))
  const parts = [...kept, ...to.cargo.flatMap(c => c.part && !ids.has(c.id) ? [c.part] : [])]
  ec.runPromotedBoxes.clear()
  for (const p of parts) if (live.has(p.id)) ec.runPromotedBoxes.add(p.id)
  if (parts.length !== scene.parts.length || parts.some((p, i) => p !== scene.parts[i])) {
    const present = new Set(parts.map(p => p.id))
    const selected = selectedIds.filter(id => present.has(id))
    if (selected.length !== selectedIds.length) ec.store.selectMany(selected)
    ec.store.setRunScene({ ...scene, parts })
  }
  sync()

  if (to.edited) rebindProgram(ec.program, ec.sim, ec.store.getState().scene.parts, true)
  syncScanPeriod(ec.program, ec)
  ec.resendLinks()
  ec.recording.rewind(to.step / ec.sim.runHz!, ec.sim.runHz!)
}
