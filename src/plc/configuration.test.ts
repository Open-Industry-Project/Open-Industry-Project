import { describe, expect, it } from 'vitest'
import { compile } from './compile'
import { extractController } from './controller'
import { exportProgram, readConfiguration, toPlcopenXml } from './exchange/export'
import { importIecText } from './exchange/importText'
import { importPlcopenXml } from './exchange/importXml'
import { TaskScheduler } from './scanEngine'
import { definitionAt, renameTag, tagRenamesForScene } from './tags'
import type { CompiledProgram } from './types'

const counter = `PROGRAM Count
VAR_INPUT Addend : INT; END_VAR
VAR_OUTPUT n : INT; END_VAR
n := n + Addend;
END_PROGRAM`

const cell = `${counter}
CONFIGURATION Cell
  VAR_GLOBAL go : BOOL := TRUE; total : INT; END_VAR
  RESOURCE LeftSide ON PLC
    TASK T(SINGLE := go, PRIORITY := 0);
    PROGRAM A WITH T : Count(Addend := 2, n => total);
  END_RESOURCE
  RESOURCE RightSide ON PLC
    TASK T(INTERVAL := T#10ms, PRIORITY := 1);
    PROGRAM B WITH T : Count(Addend := a.N);
  END_RESOURCE
END_CONFIGURATION`

const direct = `PROGRAM Echo
VAR_INPUT Button : BOOL; END_VAR
VAR_OUTPUT Lamp : BOOL; END_VAR
Lamp := Button;
END_PROGRAM
CONFIGURATION Test
  TASK Pulse(SINGLE := %IX0.0, PRIORITY := 0);
  PROGRAM Unit1 WITH Pulse : Echo(Button := %IX0.1, Lamp => %QX0.2);
END_CONFIGURATION`

describe('typed configuration', () => {
  it('samples events after periodic releases and shares connected values across resources', () => {
    const p = compile(cell)
    expect(p.tasks).toEqual([
      { name: 'LeftSide.T', kind: 'event', periodSec: 0, priority: 0, trigger: 'go', programs: ['A'] },
      { name: 'RightSide.T', kind: 'periodic', periodSec: 0.01, priority: 1, programs: ['B'] },
    ])
    const s = new TaskScheduler({ tasks: p.tasks, tick: p.scan, tickTask: p.scanTask, taskRan: p.taskRan })
    expect(s.advance(0.01).scans).toBe(2)
    expect(p.watch).toMatchObject({ 'A.n': 2, 'B.n': 0, total: 2 })
    expect(s.advance(0.02).scans).toBe(2)
    expect(p.watch).toMatchObject({ 'A.n': 2, 'B.n': 4, total: 2 })
    p.setInput('go', false)
    expect(s.advance(0.005).scans).toBe(0)
    p.setInput('go', true)
    expect(s.advance(0.005).scans).toBe(2)
    expect(p.watch).toMatchObject({ 'A.n': 4, 'B.n': 6, total: 4 })
  })

  it('binds direct addresses and only copies pins when the task runs', () => {
    const p = compile(direct)
    p.setInput('%IX0.0', true)
    p.setInput('%IX0.1', true)
    p.scan(0.01)
    expect(p.get('%QX0.2')).toBe(true)
    p.setInput('%IX0.1', false)
    p.scan(0.01)
    expect(p.get('%QX0.2')).toBe(true)
    p.setInput('%IX0.0', false)
    p.scan(0.01)
    p.setInput('%IX0.0', true)
    p.scan(0.01)
    expect(p.get('%QX0.2')).toBe(false)
  })

  it('shares a direct trigger with the PROGRAM that already declares the point', () => {
    const p = compile(direct.replace('VAR_INPUT Button', 'VAR Edge AT %IX0.0 : BOOL; END_VAR\nVAR_INPUT Button'))
    p.setInput('%IX0.0', true)
    p.scan(0.01)
    expect(p.get('Unit1.Edge')).toBe(true)
    expect(p.taskRan!(0)).toBe(true)
  })

  it('samples events by priority after a producing instance and before untasked programs', () => {
    const p = compile(`PROGRAM Flag
VAR_OUTPUT ready : BOOL; END_VAR
ready := TRUE;
END_PROGRAM
${counter}
CONFIGURATION Cell
  VAR_GLOBAL start : BOOL := TRUE; END_VAR
  TASK Consume(SINGLE := Producer.ready, PRIORITY := 2);
  TASK Publish(SINGLE := start, PRIORITY := 1);
  PROGRAM Reader WITH Consume : Count(Addend := 4);
  PROGRAM Producer WITH Publish : Flag;
  PROGRAM Last : Count(Addend := Reader.n);
END_CONFIGURATION`)
    p.scan(0.01)
    expect(p.get('Last.n')).toBe(4)
    p.scan(0.01)
    expect(p.get('Last.n')).toBe(8)
    expect(p.get('Reader.n')).toBe(4)
  })

  it('keeps time between rising edges even when the task was idle', () => {
    const p = compile(`PROGRAM Delay
VAR timer : TON; END_VAR
VAR_OUTPUT done : BOOL; END_VAR
timer(IN := TRUE, PT := T#40ms, Q => done);
END_PROGRAM
CONFIGURATION Cell
  VAR_GLOBAL pulse : BOOL := TRUE; END_VAR
  TASK Sample(SINGLE := pulse, PRIORITY := 0);
  PROGRAM A WITH Sample : Delay;
END_CONFIGURATION`)
    p.scan(0.01)
    expect(p.get('A.done')).toBe(false)
    p.setInput('pulse', false)
    p.scan(0.05)
    expect(p.get('A.done')).toBe(false)
    p.setInput('pulse', true)
    p.scan(0.01)
    expect(p.get('A.done')).toBe(true)
  })

  it('copies output to a later program input immediately after its source runs', () => {
    const p = compile(`${counter}
CONFIGURATION Cell
  PROGRAM A : Count(Addend := -2, n => b.addend);
  PROGRAM B : Count;
END_CONFIGURATION`)
    p.scan(0.01)
    expect(p.get('B.n')).toBe(-2)
  })
})

it('restores the edge memory on a state transfer and clears it on restart', () => {
  const p = compile(cell)
  p.scan(0.01)
  const next = compile(cell)
  next.restoreArena!(p.captureArena!()!)
  next.restoreClocks!(p.scanClocks!())
  next.scan(0.01)
  expect(next.get('total')).toBe(2)
  expect(next.taskRan!(0)).toBe(false)
  next.restart!()
  next.scan(0.01)
  expect(next.get('total')).toBe(2)
  expect(next.taskRan!(0)).toBe(true)
})

it('keeps advanced configurations out of the periodic task table', () => {
  expect(extractController(cell)).toBeNull()
  expect(extractController(direct.replace('SINGLE := %IX0.0', 'INTERVAL := T#5ms'))).toBeNull()
})

it('follows declarations across task and pin references without renaming tasks or instances', () => {
  const scope = { kind: 'pou', name: 'Count' } as const
  const renamed = renameTag(cell, scope, 'n', 'runningTotal').source!
  expect(renamed).toContain('runningTotal => total')
  expect(renamed).toContain('Addend := a.runningTotal')
  const switched = renameTag(renamed, { kind: 'controller' }, 'go', 'pending').source!
  expect(switched).toContain('SINGLE := pending')
  expect(compile(switched).tasks[0]!.trigger).toBe('pending')
  const output = cell.indexOf('n : INT')
  expect(definitionAt(cell, cell.indexOf('n => total'))).toBe(output)
  expect(definitionAt(cell, cell.indexOf('a.N') + 2)).toBe(output)
  expect(tagRenamesForScene(cell, scope, 'n', 'hits', null)).toEqual([{ from: 'A.n', to: 'A.hits' }, { from: 'B.n', to: 'B.hits' }])
})

describe.each(['iec-text', 'plcopen-xml'] as const)('%s configuration exchange', (target) => {
  const roundTrip = (source: string) => {
    const { content } = exportProgram(source, target)
    return (target === 'iec-text' ? importIecText : importPlcopenXml)(content).source
  }

  it('keeps resource ownership, local task names, instance retention and pin mappings', () => {
    const original = cell.replace('LeftSide ON PLC', 'LeftSide ON Processor\n    VAR_GLOBAL localCount : INT; END_VAR')
      .replace('PROGRAM A WITH', 'PROGRAM RETAIN A WITH')
    const restored = roundTrip(original)
    const config = readConfiguration(restored)!
    expect(config.resources[0]).toMatchObject({ on: 'Processor', globalNames: ['localCount'] })
    expect(config.programs[0]!.retain).toBe(true)
    const p = compile(restored)
    expect(p.tasks).toEqual(compile(original).tasks)
    p.scan(0.01)
    p.scan(0.01)
    expect(p.watch).toMatchObject({ 'A.n': 2, 'B.n': 2, total: 2 })
  })

  it('keeps even a single wired instance or event-driven program', () => {
    for (const src of [direct, direct.replace('SINGLE := %IX0.0', 'INTERVAL := T#10ms'), direct.replace('(Button := %IX0.1, Lamp => %QX0.2)', '')]) {
      const restored = roundTrip(src)
      expect(compile(restored).tasks).toEqual(compile(src).tasks)
      if (src.includes('Lamp =>')) expect(restored).toContain('Lamp => %QX0.2')
    }
  })
})

it('rejects malformed pin or trigger values before reconstructing ST from XML', () => {
  const xml = toPlcopenXml(direct)
  expect(() => importPlcopenXml(xml.replace('value="%IX0.1"', 'value="TRUE); PROGRAM Extra : Echo(Button := TRUE"'))).toThrow(/invalid task trigger or PROGRAM/)
  expect(() => importPlcopenXml(xml.replace('single="%IX0.0"', 'single="TRUE, INTERVAL := T#10ms"'))).toThrow(/invalid task trigger or PROGRAM/)
})

it.each([
  ['SINGLE := go', 'SINGLE := total', /trigger must be BOOL/],
  ['SINGLE := go', 'SINGLE := go, INTERVAL := T#0ms', /longer than zero/],
  ['TASK T(SINGLE', 'TASK Other(SINGLE', /unknown TASK 'T'/],
  ['Addend := 2', 'Addend := go', /cannot assign BOOL/],
  ['Addend := a.N', 'Addend := a.Addend', /VAR_OUTPUT/],
  ['Addend := 2', 'Addend := 2, Addend := 3', /connected twice/],
  ['n => total', 'n => B.Addend', /more than one source/],
  ['n => total', 'n => %IX0.1', /read-only/],
  ['Addend := 2', 'Addend := 2 + 3', /takes a literal/],
  ['n => total', 'n => %QX0.1', /does not fit/],
] as const)('rejects invalid configuration endpoint or task %s → %s', (from, to, error) => {
  expect(() => compile(cell.replace(from, to))).toThrow(error)
})

describe('typed periodic tasks with an extra rising edge', () => {
  const source = `PROGRAM Track
VAR n : DINT; elapsed : TIME; delay : TON; END_VAR
n := n + 1;
delay(IN := TRUE, PT := T#1s, ET => elapsed);
END_PROGRAM
CONFIGURATION Cell
VAR_GLOBAL go : BOOL; END_VAR
RESOURCE CPU ON PLC
TASK Sample(SINGLE := go, INTERVAL := T#20ms, PRIORITY := 1);
PROGRAM A WITH Sample : Track;
END_RESOURCE
END_CONFIGURATION`

  function scheduler(p: CompiledProgram, maxCatchUp = 8) {
    return new TaskScheduler({ tasks: p.tasks, tick: p.scan, tickTask: p.scanTask, taskRan: p.taskRan }, { maxCatchUp })
  }

  it('keeps the period, coalesces coincident releases and advances timers only once', () => {
    const xml = exportProgram(source, 'plcopen-xml').content
    expect(xml).toContain('single="go" interval="T#20ms"')
    for (const src of [source, exportProgram(source, 'iec-text').content, importPlcopenXml(xml).source]) {
      const p = compile(src)
      const s = scheduler(p)
      expect(s.advance(0.005).scans).toBe(0)
      p.setInput('go', true)
      expect(s.advance(0.005).scans).toBe(1)
      expect(s.advance(0.01).scans).toBe(1)
      expect(p.get('A.elapsed')).toBe(10)
      p.setInput('go', false)
      expect(s.advance(0.01).scans).toBe(0)
      p.setInput('go', true)
      expect(s.advance(0.01).scans).toBe(1)
      expect(s.advance(0.005).scans).toBe(0)
      expect(p.get('A.n')).toBe(3)
      expect(p.get('A.elapsed')).toBe(30)
      p.setInput('go', false)
      expect(s.advance(0.005).scans).toBe(0)
      p.setInput('go', true)
      expect(s.advance(0.035).scans).toBe(3)
      expect(p.get('A.n')).toBe(6)
      expect(p.get('A.elapsed')).toBe(75)
      expect(s.advance(0.015).scans).toBe(1)
      expect(p.get('A.elapsed')).toBe(90)
    }
  })

  it('samples once on a catch-up step and honors the interval backlog cap', () => {
    const p = compile(source)
    const s = scheduler(p, 2)
    p.setInput('go', true)
    expect(s.advance(0)).toEqual({ scans: 0, overrun: false })
    expect(s.advance(0.1)).toEqual({ scans: 3, overrun: true })
    expect(p.get('A.elapsed')).toBe(80)
    expect(s.advance(0.01).scans).toBe(0)
    expect(s.advance(0.01).scans).toBe(1)
    expect(p.get('A.elapsed')).toBe(100)
  })

  it('resets both edge history and task clocks on restart', () => {
    const p = compile(source)
    const s = scheduler(p)
    for (let i = 0; i < 2; i++) {
      p.setInput('go', true)
      expect(s.advance(0.01).scans).toBe(1)
      expect(p.get('A.n')).toBe(1)
      expect(p.get('A.elapsed')).toBe(0)
      p.restart!()
      s.reset()
    }
  })
})
