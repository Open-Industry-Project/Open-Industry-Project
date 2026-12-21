// Use live fields so calendar and text operations run at scan time.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const source = `VAR_INPUT Year : DINT; Duration : WSTRING[96]; Stamp : STRING[64]; LongDuration : STRING[32]; Span : WSTRING[48]; END_VAR
VAR
  Elapsed : TIME; Display : STRING[72]; Day : DATE; Built, Parsed : LDT;
  Gauge : REAL := 0.1; Reading : STRING[32]; Clipped : WSTRING[4]; LongDisplay : STRING[33]; Minimum : LTIME;
END_VAR
Elapsed := WSTRING_TO_TIME(Duration);
Display := TIME_TO_STRING(Elapsed);
Day := CONCAT_DATE(Year, 1, 1);
Built := CONCAT_LDT(Year, 1, 1, 1, 2, 3, 4);
Parsed := STRING_TO_LDT(Stamp);
Reading := REAL_TO_STRING(Gauge);
Clipped := TO_WSTRING(Gauge);
LongDisplay := TIME_TO_STRING(STRING_TO_TIME(LongDuration));
Minimum := WSTRING_TO_LTIME(Span);`

const inputs = {
  Year: 2024, Duration: 'T#-1m0.0078125ms', Stamp: 'LDT#2024-02-29-01:02:03.123456789',
  // The last character comes from a second 32-byte chunk.
  LongDuration: 'T#-8640000000000037000000ms', Span: 'LT#-9_223_372_036_854_775_808.0_0ns',
}
const expected = {
  Elapsed: -60000.0078125, Display: 'T#-1m0.007813ms', Day: 1704067200000,
  Built: '1704070923004000000', Parsed: '1709168523123456789',
  Reading: '0.10000000149011612', Clipped: '0.10', LongDisplay: 'T#-100000000000000d10h11m40s160ms',
  Minimum: '-9223372036854775808',
}

export async function verifyPlcConversions(vite, exe, target) {
  const load = name => vite.ssrLoadModule('/src/' + name + '.ts')
  const { emptyProject } = await load('core/project/project')
  const { projectToOipBytes } = await load('core/project/projectArchive')
  const { openWebProject } = await load('sim/webProject')
  const { compile } = await load('plc/compile')
  const bytes = await projectToOipBytes({ ...emptyProject('Conversions'), simHz: 100, stScanMs: 10, stProgram: source })
  const path = resolve(target, 'plc-conversions.oip')
  writeFileSync(path, bytes)
  const tags = Object.keys(expected)
  const native = fields => spawnSync(exe, ['--project', path, '--steps', '100',
    ...Object.entries(fields).flatMap(([name, value]) => ['--input', '1:' + name + '=' + JSON.stringify(value)]),
    ...tags.flatMap(name => ['--watch', name])], { encoding: 'utf8', windowsHide: true, timeout: 30000 })
  const result = native(inputs)
  assert.equal(result.status, 0, result.stderr)
  const { watch, checks } = JSON.parse(result.stdout)
  assert.deepEqual(watch, expected)
  assert.deepEqual(checks.map(check => check.step), [100])
  const web = await openWebProject(bytes)
  const plc = compile(source)
  const run = web.instance({ recordInputs: true })
  try {
    for (const [name, value] of Object.entries(inputs)) {
      run.input({ type: 'fieldInput', name, value })
      plc.setInput(name, value)
    }
    plc.scan(0.01)
    assert.deepEqual(Object.fromEntries(tags.map(name => [name, plc.get(name)])), expected)
    run.step(100)
    assert.deepEqual(run.inspect(tags).tags, expected)
    const log = run.recording()
    assert.deepEqual(log.checks, checks)
    const replay = web.replay(log)
    try { assert.deepEqual(replay.inspect(tags), run.inspect(tags)) } finally { replay.dispose() }
  } finally { run.dispose() }

  const fault = '10000-1-1 is not a date'
  const message = `step 2: PLC scan failed: ${fault} (line 8, column 8)`
  const invalid = native({ Year: 10000 })
  assert.equal(invalid.status, 1)
  assert.equal(invalid.stderr.trim(), 'oip-headless: ' + message)
  const bad = web.instance()
  try {
    bad.input({ type: 'fieldInput', name: 'Year', value: 10000 })
    assert.throws(() => bad.step(2), { message })
  } finally { bad.dispose() }
  plc.setInput('Year', 10000)
  assert.throws(() => plc.scan(0.01), {
    message: fault, pos: { line: 8, col: 8, offset: source.indexOf('CONCAT_DATE') },
  })
  console.log('PASS PLC calendar, duration and real conversions on native, Wasm and replay')
}
