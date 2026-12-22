// Node exercises of the binary desktop worker use the real packet framing.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import process from 'node:process'

// A wide frame can span many pipe reads. Copy each byte once, including
// when a read contains the end of one packet and the start of the next.
export async function* packets(output) {
  const prefix = Buffer.allocUnsafe(4)
  let data = prefix
  let used = 0
  for await (const chunk of output) {
    let at = 0
    while (at < chunk.length) {
      const n = Math.min(data.length - used, chunk.length - at)
      chunk.copy(data, used, at, at + n)
      used += n
      at += n
      if (used < data.length) continue
      used = 0
      if (data === prefix) {
        const size = prefix.readUInt32LE()
        assert.ok(size >= 4 && size <= 256 * 1024 * 1024, 'invalid world packet size')
        if (size <= chunk.length - at) {
          yield decode(chunk.subarray(at, at + size))
          at += size
        } else data = Buffer.allocUnsafe(size)
      } else {
        yield decode(data)
        data = prefix
      }
    }
  }
  assert.ok(data === prefix && used === 0, 'truncated world packet')
}

function decode(data) {
  const offset = data.readUInt32LE() + 4
  assert.ok(offset <= data.length, 'invalid world header size')
  const header = JSON.parse(data.toString('utf8', 4, offset))
  if (header.type === 'frame') {
    const rows = header.poseRows?.length ?? header.count
    const surfaceWords = header.surfaces?.reduce((n, [, words]) => n + words, 0) ?? 0
    const n = header.watchBytesLength ?? 0
    assert.equal(data.length - offset, (rows * 7 + surfaceWords) * 4 + n)
    if (n) header.plc.watchBytes = Uint8Array.from(data.subarray(data.length - n)).buffer
  } else if (header.type === 'probe') header.bytes = data.subarray(offset)
  else assert.equal(data.length, offset)
  return header
}

export function openWorker(exe, onScanChanges, onFrame, onTagChanges, onFault) {
  return openPipe(exe, '--worker', onScanChanges, onFrame, onTagChanges, onFault)
}

export function openPlcProbe() {
  const profile = process.argv.includes('--debug') ? 'debug' : 'release'
  const exe = resolve(import.meta.dirname, '../target', profile, process.platform === 'win32' ? 'oip-headless.exe' : 'oip-headless')
  assert.ok(existsSync(exe), 'Build the Rust host with npm run native:headless:build first')
  const pipe = openPipe(exe, '--plc-probe')
  return {
    async request(type, params) {
      pipe.send({ type, ...params })
      const reply = await pipe.receive('probe')
      if (reply.error) throw Error(reply.error)
      return reply
    },
    close: pipe.close,
    finish: pipe.finish,
  }
}

function openPipe(exe, arg, onScanChanges, onFrame, onTagChanges, onFault) {
  const child = spawn(exe, [arg], {
    env: { ...process.env, OIP_MOTION: 'Local\\OipTest-' + randomUUID() },
    windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
  })
  // A force can write the sign bit of a REAL. JSON.stringify collapses -0.
  const negativeZero = JSON.rawJSON('-0.0')
  const send = msg => {
    const bytes = Buffer.from(JSON.stringify(msg, (_, v) => Object.is(v, -0) ? negativeZero : v))
    const prefix = Buffer.alloc(4)
    prefix.writeUInt32LE(bytes.length)
    child.stdin.write(Buffer.concat([prefix, bytes]))
  }
  const replies = packets(child.stdout)
  let frame
  const receive = async type => {
    for (;;) {
      const { done, value } = await replies.next()
      assert.ok(!done, 'unexpected end of pipe')
      if (value.type === 'frame' && value.tagChanges) onTagChanges?.(value.tagChanges)
      if (value.type === type) return value
      if (value.type === 'frame') {
        frame = value
        onFrame?.(value)
      }
      else if (value.type === 'scanChanges' && onScanChanges) onScanChanges(value)
      else if (value.type === 'tagChanges' && onTagChanges) onTagChanges(value.changes)
      else if (value.type === 'plcFault' && onFault) onFault(value)
      else if (!(onFault && value.type === 'plcCapabilities')) assert.equal(value.type, 'alive', value.reason ?? value.message)
    }
  }
  return {
    send, receive, get frame() { return frame },
    close() { child.kill() },
    async finish() {
      child.stdin.end()
      assert.ok((await replies.next()).done)
    },
  }
}
