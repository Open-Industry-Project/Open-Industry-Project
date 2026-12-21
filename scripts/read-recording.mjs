// Read an exported run independently of the editor, one JSON object per line: a summary, then the sampled frames in
// time order with each exact tag change (core/live/tagChanges.ts) as a line of its own, `{ change: true, ... }`, before
// the first sample after it. A file saved before the tag history existed has no change lines. A file saved with replay
// data says so in the summary.
import { openRecording, recordingJson } from './lib/recordingFile.mjs'
import { once } from 'node:events'
import { createServer } from './lib/cliVite.mjs'

const [, , path, cargo] = process.argv
if (!path || (cargo !== undefined && !/^\d+$/.test(cargo))) {
  throw new Error('Usage: node scripts/read-recording.mjs run.oiprec [cargo-id]')
}
const vite = await createServer({ logLevel: 'error' })
try {
  const wire = await vite.ssrLoadModule('/src/core/live/liveFrameWire.ts')
  const { recordedBodies } = await vite.ssrLoadModule('/src/core/cargoSnapshot.ts')
  const { header, readFrame } = openRecording(path, wire)
  const { times, gaps, events, tags, replay, scans } = header
  const breaks = new Set(gaps)
  const change = ([time, tag, value, part]) => ({ change: true, time, tag, value, ...(part !== undefined ? { part } : {}) })
  console.log(recordingJson({ start: times[0], end: times.at(-1), frames: times.length, events,
    ...(scans && { scans: { ...scans, ranges: scans.ranges.map(({ changes, ...range }) => ({ ...range, changes: changes.length })) } }),
    ...(tags ? { tagsExactFrom: tags.exactFrom, tagsAtStart: tags.start.map(change), tagChanges: tags.changes.length } : {}),
    // the input log itself is not printed: it holds the project and its program. scripts/replay-recording.mjs replays it.
    ...(replay ? { replay: { build: replay.build, until: replay.log.end / replay.log.hz, inputs: replay.log.inputs.length } } : {}) }))
  // the changes go out only in a whole listing: a cargo's listing is its trajectory and Watch values
  const changes = tags && cargo === undefined ? tags.changes : []
  const releases = scans && cargo === undefined ? scans.ranges.flatMap((r, range) => r.changes.map(
    ([time, scan, tag, value]) => ({ time, scan, tag, value, range }))) : []
  let next = 0
  let release = 0
  const write = async (row) => {
    if (!process.stdout.write(recordingJson(row) + '\n')) await once(process.stdout, 'drain')
  }
  const flush = async time => {
    while (next < changes.length || release < releases.length) {
      const field = changes[next]?.[0] ?? Infinity
      const plc = releases[release]?.time ?? Infinity
      if (Math.min(field, plc) > time) break
      await write(plc <= field ? releases[release++] : change(changes[next++]))
    }
  }
  for (const time of times) {
    const decoder = readFrame()
    await flush(time)
    const row = { time, gap: breaks.has(time), watch: decoder.watch() }
    if (cargo !== undefined) {
      row.position = decoder.position(Number(cargo))
      const bounds = decoder.shellBounds(Number(cargo))
      if (bounds) row.shellBounds = bounds
    } else {
      const frame = decoder.frame()
      row.tags = frame.tags
      row.joints = frame.joints
      row.bodies = recordedBodies(frame)
    }
    await write(row)
  }
  await flush(Infinity)
} finally {
  await vite.close()
}
