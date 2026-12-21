import { describe, expect, it } from 'vitest'
import { diagnostics } from './diagnostics'
import { compile } from './compile'
import { extractController } from './controller'
import { exportProgram } from './exchange/export'
import { importIecText } from './exchange/importText'
import { importPlcopenXml } from './exchange/importXml'
import { LocalPlcLink } from './link/plcLink'
import { TaskScheduler } from './scanEngine'
import { definitionAt, renameTag } from './tags'
import type { CompiledProgram } from './types'

const definitions = `FUNCTION_BLOCK Count
VAR_INPUT gain : INT := 1; END_VAR
VAR_OUTPUT n : INT; elapsed : TIME; END_VAR
VAR delay : TON; END_VAR
n := n + gain;
delay(IN := TRUE, PT := T#1s, ET => elapsed);
END_FUNCTION_BLOCK
PROGRAM Worker
VAR RETAIN counter : Count; END_VAR
VAR_OUTPUT seen : INT; END_VAR
seen := counter.n;
END_PROGRAM`

const source = `${definitions}
CONFIGURATION Cell
  VAR_GLOBAL wake : BOOL; total : INT; END_VAR
  RESOURCE Cpu ON PLC
    TASK Fast(INTERVAL := T#10ms, PRIORITY := 0);
    TASK Slow(INTERVAL := T#30ms, PRIORITY := 1);
    PROGRAM Line WITH Slow : Worker(Counter WITH fast, seen => total);
  END_RESOURCE
  VAR_ACCESS
    Speed : Cpu.Line.counter.gain : INT READ_WRITE;
    Reading : Cpu.Line.counter.n : INT;
  END_VAR
END_CONFIGURATION`

function scheduler(p: CompiledProgram) {
  return new TaskScheduler({ tasks: p.tasks, tick: p.scan, tickTask: p.scanTask, taskRan: p.taskRan })
}

describe('typed independently scheduled function blocks', () => {
  it('runs a block on the task clock over the storage of its parent program through ST and PLCopen XML', () => {
    const xml = exportProgram(source, 'plcopen-xml')
    expect(xml.content).toContain('<blockTask name="counter" task="Fast"/>')
    expect(xml.warnings.join(' ')).toContain('Function block task associations')
    for (const src of [source, importPlcopenXml(xml.content).source, importIecText(exportProgram(source, 'iec-text').content).source]) {
      const p = compile(src)
      expect(p.tasks[0]).toMatchObject({ name: 'Fast', programs: [], blocks: ['Line.counter'] })
      const s = scheduler(p)
      expect(s.advance(0.02).scans).toBe(2)
      expect(p.watch).toMatchObject({ Reading: 2, 'Line.counter.elapsed': 10, 'Line.seen': 0, total: 0 })
      p.setInput('Speed', 3)
      expect(s.advance(0.01).scans).toBe(2)
      expect(p.watch).toMatchObject({ Reading: 5, 'Line.counter.elapsed': 20, 'Line.seen': 5, total: 5 })
    }
  })

  it('coalesces periodic and rising-edge releases, including when the parent body is empty', () => {
    const p = compile(source.replace('Fast(INTERVAL', 'Fast(SINGLE := wake, INTERVAL').replace('seen := counter.n;', ''))
    const s = scheduler(p)
    p.setInput('wake', true)
    expect(s.advance(0.005).scans).toBe(1)
    p.setInput('wake', false)
    expect(s.advance(0.005).scans).toBe(1)
    p.setInput('wake', true)
    expect(s.advance(0.01).scans).toBe(1)
    expect(p.watch).toMatchObject({ Reading: 3, 'Line.counter.elapsed': 15 })
  })

  it('keeps identical task names on different resources separate and calls blocks after same-task programs', () => {
    const p = compile(`${definitions}
CONFIGURATION Cell
  RESOURCE East ON PLC
    TASK Tick(INTERVAL := T#10ms, PRIORITY := 0);
    PROGRAM A WITH Tick : Worker(counter WITH Tick);
  END_RESOURCE
  RESOURCE West ON PLC
    TASK Tick(INTERVAL := T#20ms, PRIORITY := 0);
    PROGRAM B WITH Tick : Worker(counter WITH Tick);
  END_RESOURCE
END_CONFIGURATION`)
    scheduler(p).advance(0.02)
    expect(p.watch).toMatchObject({ 'A.counter.n': 2, 'A.seen': 1, 'B.counter.n': 1, 'B.seen': 0 })
  })

  it('uses the same forced values as the parent', () => {
    const p = compile(source)
    expect(p.hold!({ 'Line.counter.n': 17 }).has('Line.counter.n')).toBe(true)
    p.applyHeld!()
    p.scanTask(0, 0.01)
    expect(p.get('Reading')).toBe(17)
    p.hold!({})
    p.scanTask(0, 0.01)
    expect(p.get('Reading')).toBe(18)
  })
})

it('restores retained block values on a warm restart and clears them on a cold one', () => {
  const p = compile(source)
  p.scanTask(0, 0.01)
  p.restart!('warm')
  p.scanTask(0, 0.01)
  expect(p.get('Reading')).toBe(2)
  p.restart!()
  expect(p.get('Reading')).toBe(0)
})

it('preserves a sole instance alias, source configuration, rename and go-to-definition', () => {
  const simple = source.replace(/VAR_ACCESS[\s\S]+?END_VAR/, '').replace(', seen => total', '')
  expect(extractController(simple)).toBeNull()
  const link = new LocalPlcLink(simple)
  expect(link.aliases?.get('seen')).toBe('Line.seen')
  const renamed = renameTag(simple, { kind: 'pou', name: 'Worker' }, 'counter', 'tally').source!
  expect(renamed).toContain('tally WITH fast')
  expect(definitionAt(simple, simple.indexOf('Counter WITH fast'))).toBe(simple.indexOf('counter : Count'))
  expect(compile(renamed).tasks[0]?.blocks).toEqual(['Line.tally'])
  const xml = exportProgram(simple, 'plcopen-xml').content
  expect(() => importPlcopenXml(xml.replace('task="Fast"', 'task="Fast); END_RESOURCE"'))).toThrow(/invalid configuration identifier/)
})

it.each([
  ['Counter WITH fast', 'Counter WITH Missing', /unknown TASK/],
  ['Counter WITH fast', 'Counter WITH fast, counter WITH Slow', /already has a task/],
  ['Counter WITH fast', 'seen WITH fast', /must be a function block/],
  ['seen := counter.n;', 'IF TRUE THEN counter(); END_IF;', /already calls/],
  ['VAR_INPUT gain : INT := 1;', 'VAR_IN_OUT gain : INT;', /needs VAR_IN_OUT/],
] as const)('rejects invalid block task association %#', (from, to, error) => {
  const bad = source.replace(from, to)
  expect(() => compile(bad)).toThrow(error)
  expect(diagnostics(bad).some((d) => d.origin === 'configuration' && error.test(d.message))).toBe(true)
})
