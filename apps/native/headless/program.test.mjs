// Compare the standalone Rust program worker (`oip-headless --program-worker`)
// against the TypeScript program session (`createProgramSession`) across check,
// incremental UTF-16 edits, resync, surface, facts, and organizer queries.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createServer } from '../../../scripts/lib/cliVite.mjs'

const exe = resolve(import.meta.dirname, '../target/release', process.platform === 'win32' ? 'oip-headless.exe' : 'oip-headless')
const factory = resolve(import.meta.dirname, '../target/palletizer.world.json')

function frame(message) {
  const bytes = Buffer.from(JSON.stringify(message), 'utf8')
  const header = Buffer.alloc(4)
  header.writeUInt32LE(bytes.byteLength)
  return Buffer.concat([header, bytes])
}

function askNative(messages) {
  const p = spawnSync(exe, ['--program-worker'], {
    input: Buffer.concat(messages.map(frame)), timeout: 60000, windowsHide: true,
  })
  assert.ifError(p.error)
  assert.equal(p.status, 0, p.stderr.toString())
  const replies = []
  for (let at = 0; at < p.stdout.length;) {
    const length = p.stdout.readUInt32LE(at)
    const start = at + 4
    at = start + length
    assert.ok(length && at <= p.stdout.length)
    replies.push(JSON.parse(p.stdout.subarray(start, at).toString('utf8')))
  }
  assert.equal(replies.length, messages.length)
  return replies
}

function stripTiming(reply) {
  const copy = { ...reply }
  delete copy.elapsedMs
  delete copy.backend
  return copy
}

const largeSrc = `TYPE Pair : STRUCT Button : BOOL; Speed : REAL; END_STRUCT END_TYPE
PROGRAM Line
VAR_INPUT Lamp : ARRAY[0..9999] OF BOOL; END_VAR
VAR_OUTPUT Eye : ARRAY[0..9999] OF DINT; END_VAR
VAR
  Cells : ARRAY[-2..9997] OF Pair;
  Labels : ARRAY[0..9999] OF STRING;
  Tags : ARRAY[0..9999] OF WORD;
  Low : ARRAY[-2..1] OF INT;
  Small : LINT := -99;
  Exact : LINT := LINT#-9223372036854775808;
  OnLine : BOOL;
END_VAR
END_PROGRAM`
const elements = ['Lamp[0]', 'Line.Lamp[9999]', 'Lamp[10000]', 'Lamp[-1]', 'Lamp[+1]', 'Lamp[00]', 'lamp[0]', 'Lamp[1].Q',
  'Line.Eye[0]', 'Eye[9999]', 'Cells[-2].Button', 'Line.Cells[9997].Speed', 'Cells[9997].Speed', 'Cells[9998].Speed',
  'Cells[-2]', 'Labels[9999]', 'Tags[0]', 'Line.Tags[9999]', 'Low[-2]', 'Low[1]', 'Small', 'Line.Small', 'Exact',
  'Line.Exact', 'Line.OnLine', 'OnLine']

const standalone = 'VAR Count : DINT; Run : BOOL; END_VAR\r\n' + 'Count := Count + 1;\r\n'.repeat(100) + 'Run := Count > 10;\r\n'

const pouProgram = `PROGRAM Line
VAR_INPUT
  Start : BOOL;
  Speed : REAL;
END_VAR
VAR_OUTPUT
  Motor : BOOL;
  Total : DINT;
END_VAR
VAR
  Latched : BOOL;
  BigCount : LINT;
END_VAR
Latched := Latched OR Start;
Motor := Latched AND (Speed > 0.0);
Total := Total + 1;
BigCount := BigCount + 1;
END_PROGRAM`

test('native Rust program worker matches createProgramSession across check, edits, surface, facts, and organizer', {
  timeout: 60000,
}, async () => {
  const vite = await createServer()
  const load = path => vite.ssrLoadModule('/' + path + '.ts')
  try {
    const { installCompiler } = await load('src/plc/rustCompiler')
    const { wasmCompiler } = await load('src/plc/rustCompilerWasm')
    const { createProgramSession } = await load('src/editor/program/programSession')
    installCompiler(wasmCompiler())

    const ask = { kind: 'check', controller: null, scanMs: 10 }
    const edit = { from: 4, to: 9, insert: 'OtherCount' }
    const messages = [
      { ...ask, id: 1, source: standalone },
      { ...ask, id: 2, base: 1, edit },
      { ...ask, id: 3, base: 1, edit },
      { ...ask, id: 4, base: 2, edit: { from: 4, to: 14, insert: 'Count' } },
      { ...ask, id: 5, base: 4, kind: 'surface' },
      { ...ask, id: 6, base: 5, kind: 'facts', compose: true, simulated: [], tags: { '': ['Count', 'Run', 'Missing'] } },
      { ...ask, id: 7, base: 6, kind: 'organizer', defaultName: 'PLC' },
      { ...ask, id: 8, source: pouProgram },
      { ...ask, id: 9, base: 8, kind: 'surface' },
      { ...ask, id: 10, base: 9, kind: 'facts', compose: true, simulated: [], tags: { '': ['Start', 'Line.Motor', 'Total', 'Speed'] } },
      { ...ask, id: 11, base: 10, kind: 'organizer', defaultName: 'PLC' },
    ]

    const tsSession = createProgramSession()
    const tsReplies = messages.map(m => stripTiming(tsSession(m)))
    const rustRaw = askNative(messages)
    assert.ok(rustRaw.every(r => r.backend === 'native'))
    const rustReplies = rustRaw.map(stripTiming)

    for (let i = 0; i < messages.length; i++) {
      assert.deepEqual(rustReplies[i], tsReplies[i], `mismatch on message #${i + 1} (${messages[i].kind})`)
    }

    // Check the complete editor reply as well as its size. A name and alias
    // for each cell would make a tag suggestion request several MB.
    const global = largeSrc.replace('PROGRAM Line', 'VAR_GLOBAL Lamp : BOOL; END_VAR\nPROGRAM Line')
    for (const source of [largeSrc, global]) {
      const queries = [
        { ...ask, id: 1, source, kind: 'surface' },
        { ...ask, id: 2, base: 1, kind: 'facts', compose: true, simulated: [], tags: { '': elements } },
      ]
      const session = createProgramSession()
      const replies = askNative(queries)
      assert.ok(replies.every(r => r.backend === 'native' && r.kind !== 'unsupported'))
      assert.ok(Buffer.byteLength(JSON.stringify(replies)) < 8192)
      assert.deepEqual(replies.map(stripTiming), queries.map(q => stripTiming(session(q))))
      const { kinds, surface } = replies[1].answer.facts.main
      assert.equal(surface.arrayPorts.length, 7)
      assert.deepEqual(surface.aliases, [['OnLine', 'Line.OnLine']])
      assert.equal(kinds['Lamp[0]'], source === largeSrc ? 'boolean' : undefined)
      assert.equal(kinds['Line.Lamp[9999]'], 'boolean')
      assert.equal(kinds['Cells[9997].Speed'], 'number')
      assert.equal(kinds['Cells[-2].Button'], 'boolean')
      assert.equal(kinds['Labels[9999]'], 'string')
      assert.equal(kinds.Small, 'number')
      assert.equal(kinds.Exact, 'string')
      for (const key of ['Lamp[10000]', 'Lamp[-1]', 'Lamp[+1]', 'Lamp[00]', 'lamp[0]', 'Cells[9998].Speed']) {
        assert.equal(kinds[key], undefined)
      }
    }

    // Complex multi-device controller explicitly declines with `unsupported` so NativeProgram falls back cleanly.
    const [declined] = askNative([{
      id: 1, kind: 'facts', source: pouProgram,
      controller: { tasks: [{ name: 'T', intervalMs: 10, priority: 10 }], programs: [{ name: 'Line', type: 'Line', task: 'T' }], devices: [{ id: 'd1' }] },
      scanMs: 10, compose: true, simulated: [], tags: {},
    }])
    assert.equal(declined.kind, 'unsupported')

    // Verify the flagship palletizer program matches createProgramSession natively.
    const { commands } = JSON.parse(readFileSync(factory, 'utf8')).plc
    const palletizer = commands.find(c => c.type === 'runProgram').runs[0].source
    const demoMsgs = [
      { id: 1, kind: 'check', source: palletizer, controller: null, scanMs: 10 },
      { id: 2, kind: 'surface', base: 1, controller: null, scanMs: 10 },
      { id: 3, kind: 'facts', base: 2, controller: null, scanMs: 10, compose: true, simulated: [], tags: {} },
      { id: 4, kind: 'organizer', base: 3, controller: null, scanMs: 10, defaultName: 'PLC' },
    ]
    const tsDemo = createProgramSession()
    const tsDemoReplies = demoMsgs.map(m => stripTiming(tsDemo(m)))
    const rustDemoRaw = askNative(demoMsgs)
    assert.ok(rustDemoRaw.every(r => r.backend === 'native' && r.kind !== 'unsupported'))
    const rustDemoReplies = rustDemoRaw.map(stripTiming)
    for (let i = 0; i < demoMsgs.length; i++) {
      assert.deepEqual(rustDemoReplies[i], tsDemoReplies[i], `palletizer mismatch on #${i + 1} (${demoMsgs[i].kind})`)
    }

    // Verify located %IX/%QX/%MX I/O matches createProgramSession natively.
    const locatedSrc = `VAR
  Btn AT %IX0.0 : BOOL;
  Lamp AT %QX0.0 : BOOL;
  Memo AT %MW10 : INT;
END_VAR
Lamp := Btn;
Memo := Memo + 1;`
    const locMsgs = [
      { id: 1, kind: 'check', source: locatedSrc, controller: null, scanMs: 10 },
      { id: 2, kind: 'surface', base: 1, controller: null, scanMs: 10 },
      { id: 3, kind: 'facts', base: 2, controller: null, scanMs: 10, compose: true, simulated: [], tags: { '': ['%IX0.0', '%QX0.0', 'Memo'] } },
    ]
    const tsLoc = createProgramSession()
    const tsLocReplies = locMsgs.map(m => stripTiming(tsLoc(m)))
    const rustLocRaw = askNative(locMsgs)
    assert.ok(rustLocRaw.every(r => r.backend === 'native' && r.kind !== 'unsupported'))
    const rustLocReplies = rustLocRaw.map(stripTiming)
    for (let i = 0; i < locMsgs.length; i++) {
      assert.deepEqual(rustLocReplies[i], tsLocReplies[i], `located I/O mismatch on #${i + 1} (${locMsgs[i].kind})`)
    }
  } finally {
    await vite.close()
  }
})
