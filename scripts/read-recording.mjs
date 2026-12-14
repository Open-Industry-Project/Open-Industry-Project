// Read an exported run independently of the editor, one JSON object per line: a summary, then the sampled frames in
// time order with each exact tag change (core/live/tagChanges.ts) as a line of its own, `{ change: true, ... }`, before
// the first sample after it. A file saved before the tag history existed has no change lines. A file saved with replay
// data says so in the summary.
import { readFile, stat } from 'node:fs/promises'
import { once } from 'node:events'
import { createServer } from './lib/cliVite.mjs'

const [, , path, cargo] = process.argv
if (!path || (cargo !== undefined && !/^\d+$/.test(cargo))) {
  throw new Error('Usage: node scripts/read-recording.mjs run.oiprec [cargo-id]')
}
if ((await stat(path)).size > 128 * 1024 * 1024) throw new Error('Recording exceeds 128 MiB')
const file = await readFile(path)
let offset = file.indexOf(10) + 1
if (!offset) throw new Error('Missing recording header')
const { format, version, times, lengths, gaps, events, tags, replay } = JSON.parse(file.toString('utf8', 0, offset))
const isRows = (rows) => Array.isArray(rows) && rows.every(r => Array.isArray(r) && typeof r[0] === 'number' && typeof r[1] === 'string')
if (format !== 'oip-recording' || version !== 1 || !Array.isArray(times) || !Array.isArray(lengths)
  || !times.length || times.length !== lengths.length || !Array.isArray(gaps) || !Array.isArray(events)
  || (tags !== undefined && (typeof tags.exactFrom !== 'number' || !isRows(tags.start) || !isRows(tags.changes)))
  || (replay !== undefined && (typeof replay.build !== 'string' || typeof replay.log?.hz !== 'number' || !Array.isArray(replay.log.inputs)))
  || !lengths.every(n => Number.isSafeInteger(n) && n > 0)
  || lengths.reduce((a, b) => a + b, offset) !== file.length) throw new Error('Invalid recording header')

const vite = await createServer({ logLevel: 'error' })
try {
  const { LiveFrameDecoder, LIVE_SNAPSHOT } = await vite.ssrLoadModule('/src/core/live/liveFrameWire.ts')
  if (file[offset + 1] !== LIVE_SNAPSHOT) throw new Error('Missing initial snapshot')
  const decoder = new LiveFrameDecoder()
  const breaks = new Set(gaps)
  const change = ([time, tag, value, part]) => ({ change: true, time, tag, value, ...(part !== undefined ? { part } : {}) })
  console.log(JSON.stringify({ start: times[0], end: times.at(-1), frames: times.length, events,
    ...(tags ? { tagsExactFrom: tags.exactFrom, tagsAtStart: tags.start.map(change), tagChanges: tags.changes.length } : {}),
    // the input log itself is not printed: it holds the project and its program. scripts/replay-recording.mjs replays it.
    ...(replay ? { replay: { build: replay.build, until: replay.log.end / replay.log.hz, inputs: replay.log.inputs.length } } : {}) }))
  // the changes go out only in a whole listing: a cargo's listing is its trajectory and Watch values
  const changes = tags && cargo === undefined ? tags.changes : []
  let next = 0
  const write = async (row) => {
    if (!process.stdout.write(JSON.stringify(row) + '\n')) await once(process.stdout, 'drain')
  }
  for (const [i, length] of lengths.entries()) {
    const packet = file.subarray(offset, offset + length)
    offset += length
    if (decoder.apply(packet) !== 'applied') throw new Error('Missing delta at sample ' + i)
    const time = times[i]
    while (next < changes.length && changes[next][0] <= time) await write(change(changes[next++]))
    const row = { time, gap: breaks.has(time), watch: decoder.watch() }
    if (cargo !== undefined) row.position = decoder.position(Number(cargo))
    else {
      const frame = decoder.frame()
      row.tags = frame.tags
      row.joints = frame.joints
      row.bodies = Array.from(frame.ids, (id, j) => ({
        id, part: frame.partIds[j], position: Array.from(frame.positions.subarray(j * 3, j * 3 + 3)),
        rotation: Array.from(frame.quats.subarray(j * 4, j * 4 + 4)),
      }))
    }
    await write(row)
  }
  while (next < changes.length) await write(change(changes[next++]))
} finally {
  await vite.close()
}
