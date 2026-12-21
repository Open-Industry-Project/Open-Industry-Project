import { defineMessages, t } from '../core/i18n'
import type { KeyActionId } from '../core/keymap'
import type { Command, CommandCtx, CommandUi } from './commands'
import type { RunRecording } from './controller/recording'

const M = defineMessages('replayCommand', {
  unavailable: 'Recording controls are unavailable in this view.',
  empty: 'Run the simulation with automatic recording enabled first.',
  closed: 'Open the replay timeline first.',
  first: 'Already at the first recorded sample.',
  last: 'Already at the last recorded sample.',
  slowest: 'Already at the slowest playback speed.',
  fastest: 'Already at the fastest playback speed.',
})

type ReplayAction = {
  id: string
  label: string
  keys?: KeyActionId
  requires?: 'timeline' | 'samples'
  blocked?: (r: RunRecording) => string | null
  run: (r: RunRecording, ui: CommandUi) => void
}

function command(action: ReplayAction): Command {
  const reason = ({ controller, state }: CommandCtx) => {
    const r = controller?.recording
    if (!r || state.liveFollowing || state.presenting) return t(M.unavailable)
    if (action.requires && !r.history.count) return t(M.empty)
    if (action.requires === 'timeline' && !r.timelineVisible) return t(M.closed)
    return action.blocked?.(r) ?? null
  }
  return {
    id: action.id, label: action.label, keys: action.keys, group: 'Simulation',
    findBy: [action.id === 'replay.toggle' ? 'replay' : 'replay controls', 'recording', 'history', 'playback'],
    enabled: ctx => reason(ctx) === null,
    disabledReason: reason,
    run: ({ controller, ui }) => { if (controller) action.run(controller.recording, ui) },
  }
}

const atStart = (r: RunRecording) => r.cursor <= r.history.start ? t(M.first) : null
const atEnd = (r: RunRecording) => !r.review.branch && r.cursor >= r.history.end ? t(M.last) : null

export const replayCommands: readonly Command[] = ([
  { id: 'replay.toggle', label: 'Toggle Replay', keys: 'replay.toggle', requires: 'samples', run: r => r.timeline(!r.expanded) },
  { id: 'replay.playPause', label: 'Replay: Play / Pause', keys: 'sim.playPause', requires: 'timeline', run: r => r.togglePlayback() },
  { id: 'replay.previous', label: 'Replay: Previous Sample', keys: 'replay.previous', requires: 'timeline', blocked: atStart, run: r => r.stepSample(-1) },
  { id: 'replay.next', label: 'Replay: Next Sample', keys: 'replay.next', requires: 'timeline', blocked: atEnd, run: r => r.stepSample(1) },
  { id: 'replay.start', label: 'Replay: Jump to Start', keys: 'replay.start', requires: 'timeline', blocked: atStart, run: r => r.seek(r.history.start) },
  { id: 'replay.end', label: 'Replay: Jump to End', keys: 'replay.end', requires: 'timeline', blocked: atEnd, run: r => r.seek(r.history.end) },
  { id: 'replay.slower', label: 'Replay: Slower', keys: 'sim.slower', requires: 'timeline',
    blocked: r => r.nextSpeed(-1) === undefined ? t(M.slowest) : null, run: r => r.stepSpeed(-1) },
  { id: 'replay.faster', label: 'Replay: Faster', keys: 'sim.faster', requires: 'timeline',
    blocked: r => r.nextSpeed(1) === undefined ? t(M.fastest) : null, run: r => r.stepSpeed(1) },
  { id: 'replay.exit', label: 'Replay: Exit', keys: 'ui.cancel', requires: 'timeline', run: r => r.timeline(false) },
  { id: 'recording.save', label: 'Save Recording', requires: 'samples', run: r => { void r.save() } },
  { id: 'recording.clip', label: 'Save Recording Clip', requires: 'samples', run: (_, ui) => ui.showRecordingClip() },
  { id: 'recording.toggle', label: 'Toggle Automatic Recording', run: r => r.enable(!r.enabled) },
] satisfies ReplayAction[]).map(command)
