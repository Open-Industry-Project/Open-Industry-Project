import { closeSync, fstatSync, openSync, readSync } from 'node:fs'

export const RECORDING_BYTES = 128 * 1024 * 1024

// Both CLIs print JSON for other programs. Keep the sign when a PLC variable is -0.
export function recordingJson(value, spaces) {
  return JSON.stringify(value, (_, item) => Object.is(item, -0) ? JSON.rawJSON('-0.0') : item, spaces)
}

function readBytes(path) {
  const fd = openSync(path, 'r')
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) throw Error('Expected a recording file')
    if (stat.size > RECORDING_BYTES) throw Error('Recording exceeds 128 MiB')
    // Read at most the checked size even if another writer appends to the file.
    const bytes = Buffer.allocUnsafe(stat.size)
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset)
      if (!count) throw Error('Truncated recording')
      offset += count
    }
    return bytes
  } finally {
    closeSync(fd)
  }
}

function validHeader(header, frameBytes) {
  if (header?.format !== 'oip-recording' || header.version !== 1) return false
  const { times, lengths, gaps, events, tags, replay, scans } = header
  if (!Array.isArray(times) || !Array.isArray(lengths) || !times.length || times.length !== lengths.length ||
      !Array.isArray(gaps) || !Array.isArray(events)) return false
  for (const [i, n] of lengths.entries()) {
    if (!Number.isFinite(times[i]) || (i && times[i] < times[i - 1]) ||
        !Number.isSafeInteger(n) || n <= 0 || n > frameBytes) return false
    frameBytes -= n
  }
  if (frameBytes) return false
  const rows = (list) => Array.isArray(list) && list.every(r => Array.isArray(r) && Number.isFinite(r[0]) && typeof r[1] === 'string')
  if (tags !== undefined && (!Number.isFinite(tags?.exactFrom) || !rows(tags.start) || !rows(tags.changes))) return false
  if (scans !== undefined && (!Array.isArray(scans?.ranges) || scans.ranges.some(r =>
    !Number.isFinite(r?.from) || !Number.isFinite(r.to) || r.to < r.from || !r.initial ||
    !Array.isArray(r.changes) || r.changes.some(c => !Array.isArray(c) || c.length !== 4 ||
      !Number.isFinite(c[0]) || c[0] <= r.from || c[0] > r.to || !Number.isSafeInteger(c[1]) || c[1] <= 0 ||
      typeof c[2] !== 'string' || !Object.hasOwn(r.initial, c[2]))))) return false
  if (replay === undefined) return true
  const log = replay?.log
  return typeof replay?.build === 'string' && Number.isFinite(log?.hz) && log.hz > 0 &&
    Number.isSafeInteger(log.end) && log.end >= 0 && Array.isArray(log.inputs) && Array.isArray(log.checks)
}

/** Decode with the live reader so a missing delta or malformed packet also invalidates replay. */
export function openRecording(path, { LiveFrameDecoder, LIVE_SNAPSHOT }) {
  const file = readBytes(path)
  let offset = file.indexOf(10) + 1
  if (!offset) throw Error('Missing recording header')
  const header = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(file.subarray(0, offset)))
  if (!validHeader(header, file.length - offset)) throw Error('Invalid recording header')
  if (file[offset + 1] !== LIVE_SNAPSHOT) throw Error('Missing initial snapshot')
  const decoder = new LiveFrameDecoder()
  let next = 0
  return {
    header,
    readFrame() {
      const length = header.lengths[next]
      const packet = file.subarray(offset, offset + length)
      if (decoder.apply(packet) !== 'applied') throw Error('Missing delta at sample ' + next)
      offset += length
      next++
      return decoder
    },
  }
}

export function readReplay(path, wire) {
  const { header, readFrame } = openRecording(path, wire)
  if (!header.replay) throw Error('This recording was saved without replay data. Save it again with Include replay data.')
  for (let i = 0; i < header.times.length; i++) readFrame()
  return header.replay
}
