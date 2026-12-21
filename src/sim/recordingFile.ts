import type { FlowFact } from '../core/flow/flowFacts'
import type { Recording } from '../core/live/recording'
import type { TagChange, TagChangeHistory } from '../core/live/tagChanges'
import type { ScanHistory } from '../core/live/scanHistory'
import { clipRunLog, type RunLog } from './runLog'
import { recordingHeader } from '../core/replayState'

/** The editor and headless writer use the same version 1 header and frame packets. */
export function recordingFile(clip: ReturnType<Recording['clip']>, history: TagChangeHistory,
  facts: readonly FlowFact[], from: number, to: number, replay?: { build: string; log: RunLog }, scans?: ScanHistory) {
  const { times, gaps, packets } = clip
  const lengths = packets.map(p => p.length)
  const events = facts.filter(f => f.t >= from && f.t <= to)
  const changes = history.clip(from, to)
  const row = (c: TagChange) => c.part === undefined ? [c.t, c.tag, c.value] : [c.t, c.tag, c.value, c.part]
  const tags = { exactFrom: Math.max(from, history.exactFrom), start: changes.start.map(row), changes: changes.changes.map(row) }
  const header = recordingHeader({
    format: 'oip-recording', version: 1, times, gaps, events, tags, scans: scans?.clip(from, to), lengths,
    replay: replay && { build: replay.build, log: clipRunLog(replay.log, Math.ceil(to * replay.log.hz - 1e-9)) },
  }, { frameBytes: lengths.reduce((sum, size) => sum + size, 0) })
  return [header, ...packets]
}
