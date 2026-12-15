import type { FlowFact } from '../core/flow/flowFacts'
import type { Recording } from '../core/live/recording'
import type { TagChange, TagChangeHistory } from '../core/live/tagChanges'
import { clipRunLog, type RunLog } from './runLog'

/** The editor and headless writer use the same version 1 header and frame packets. */
export function recordingFile(clip: ReturnType<Recording['clip']>, history: TagChangeHistory,
  facts: readonly FlowFact[], from: number, to: number, replay?: { build: string; log: RunLog }) {
  const { times, gaps, packets } = clip
  const events = facts.filter(f => f.t >= from && f.t <= to)
  const changes = history.clip(from, to)
  const row = (c: TagChange) => c.part === undefined ? [c.t, c.tag, c.value] : [c.t, c.tag, c.value, c.part]
  const tags = { exactFrom: Math.max(from, history.exactFrom), start: changes.start.map(row), changes: changes.changes.map(row) }
  const header = JSON.stringify({
    format: 'oip-recording', version: 1, times, gaps, events, tags, lengths: packets.map(p => p.length),
    replay: replay && { build: replay.build, log: clipRunLog(replay.log, Math.ceil(to * replay.log.hz - 1e-9)) },
  })
  return [new TextEncoder().encode(header + '\n'), ...packets]
}
