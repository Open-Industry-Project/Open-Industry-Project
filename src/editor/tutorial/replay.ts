import { defineMessages, t } from '../../core/i18n'
import type { ReplayCondition } from '../../core/project/projectTutorial'
import type { TutorialContext, TutorialStep } from './steps'

const M = defineMessages('tutorialReplay', {
  following: 'Leave the shared live view to review your own recording.',
  empty: 'Enable automatic recording under Record and run the simulation to capture samples.',
  missing: 'The requested event is missing from the visible Events list. Check ignored events or run the exercise again.',
  expired: 'That moment is older than the available recording. Record the exercise again.',
  later: 'The recording has not reached that moment yet.',
  gap: 'There is a gap in the recording at that moment.',
  open: 'Open Replay beside the simulation controls. During a run, choose Replay from the recording dropdown.',
  seek: 'Move the replay slider to {time} s.',
  leave: 'Choose Live or Close timeline to leave the recorded frame.',
  preview: 'Move the replay slider to view a recorded frame first.',
  replayOpen: 'Open replay',
  replayAt: 'Review recording (pauses live run)',
  replayLive: 'Exit replay',
})

export const replayLabel = (target: ReplayCondition): string => t(M[target.when])

/** Use the same events as the timeline. Count before checking the retained range so
 * expiring samples cannot silently move the lesson to a different occurrence. */
function targetOf({ controller, state }: TutorialContext, target: ReplayCondition): number | string {
  const { history } = controller.recording
  if (state.liveFollowing) return t(M.following)
  if (!history.count) return t(M.empty)
  if (target.when !== 'replayAt') return history.end
  let time: number
  if ('time' in target) time = target.time
  else {
    let left = target.occurrence ?? 1
    const event = controller.sim.flowFacts.shown().find(f => f.kind === target.event && --left === 0)
    if (!event) return t(M.missing)
    time = event.t + (target.offset ?? 0)
  }
  if (time < history.start) return t(M.expired)
  if (time > history.end) return t(M.later)
  return time
}

/** Only a walkthrough button calls this. A saved lesson only reads replayGate. */
export function navigateReplay(ctx: TutorialContext, target: ReplayCondition): string | void {
  const time = targetOf(ctx, target)
  if (typeof time === 'string') return time
  const r = ctx.controller.recording
  if (target.when === 'replayOpen') r.timeline(true)
  else if (target.when === 'replayLive') {
    if (!r.preview) return t(M.preview)
    r.leave()
  } else {
    const sample = r.history.sample(time)
    if (!sample || sample.gap) return t(M.gap)
    r.seek(time)
  }
}

export function replayGate(target: ReplayCondition): Required<Pick<TutorialStep, 'done' | 'waiting'>> & Pick<TutorialStep, 'begin'> {
  if (target.when === 'replayLive') {
    // An untouched live view or a new run is not a return from replay.
    let previewRun: number | undefined
    return {
      begin: () => { previewRun = undefined },
      done: ({ controller: c, state }) => {
        if (state.liveFollowing || !c.recording.history.count) return false
        if (c.recording.preview) previewRun = c.sim.runEpoch
        return !c.recording.preview && previewRun !== undefined && previewRun === c.sim.runEpoch
      },
      waiting: ctx => {
        const result = targetOf(ctx, target)
        return typeof result === 'string' ? result : t(ctx.controller.recording.preview ? M.leave : M.preview)
      },
    }
  }
  return {
    done: ctx => {
      const r = ctx.controller.recording
      if (!r.expanded) return false
      const time = targetOf(ctx, target)
      if (typeof time === 'string') return false
      return target.when === 'replayOpen' || (!!r.preview && !r.review.branch && !r.preview.gap && Math.abs(r.time - time) <= (target.tolerance ?? 0.15))
    },
    waiting: ctx => {
      const time = targetOf(ctx, target)
      if (typeof time === 'string') return time
      if (!ctx.controller.recording.expanded || target.when === 'replayOpen') return t(M.open)
      const r = ctx.controller.recording
      if (r.preview?.gap && Math.abs(r.time - time) <= (target.tolerance ?? 0.15)) return t(M.gap)
      return t(M.seek, { time: time.toFixed(3) })
    },
  }
}
