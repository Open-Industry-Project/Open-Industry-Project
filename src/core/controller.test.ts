// A controller table is checked for shape only: identifiers, whole positive periods, priorities.
// Whether the tasks and PROGRAM types it names exist belongs to the ST checker, because the program
// types live in source that is often mid-edit (plc/controller.ts reports those).

import { describe, expect, it } from 'vitest'
import { sameController, validateController } from './controller'

describe('a controller table is checked for shape, and only shape', () => {
  it('takes tasks and program instances, keeping only the known fields', () => {
    expect(
      validateController({
        tasks: [{ name: 'Fast', intervalMs: 10, priority: 1, colour: 'red' }],
        programs: [{ name: 'Line1', type: 'Merge', task: 'Fast' }, { name: 'Always', type: 'Watch' }],
      }),
    ).toEqual({
      ok: true,
      controller: {
        tasks: [{ name: 'Fast', intervalMs: 10, priority: 1 }],
        programs: [{ name: 'Line1', type: 'Merge', task: 'Fast' }, { name: 'Always', type: 'Watch' }],
      },
    })
  })

  it('takes the program with no type, which runs the code outside every PROGRAM', () => {
    expect(validateController({ tasks: [{ name: 'MainTask', intervalMs: 100, priority: 10 }], programs: [{ name: 'Main', task: 'MainTask' }] })).toEqual({
      ok: true,
      controller: { tasks: [{ name: 'MainTask', intervalMs: 100, priority: 10 }], programs: [{ name: 'Main', task: 'MainTask' }] },
    })
    const bad = validateController({ programs: [{ name: 'Main', type: 'not a name' }] })
    expect(bad.ok ? [] : bad.errors).toEqual([expect.stringMatching(/programs\[0\]\.type must name a PROGRAM .*or be left out/)])
  })

  it('allows a table of programs with no tasks at all', () => {
    expect(validateController({ programs: [{ name: 'A', type: 'P' }] })).toEqual({ ok: true, controller: { tasks: [], programs: [{ name: 'A', type: 'P' }] } })
  })

  it('rejects duplicate machine roots, untyped attachments and ambiguous or malformed connections', () => {
    const program = { name: 'A', type: 'Belt', machineRoot: 'belt' }
    const link = { from: 'Line.Run', to: 'A.Go' }
    const result = validateController({
      programs: [program, { ...program, name: 'B' }, { name: 'Line', machineRoot: 'line' }],
      links: [link, { from: 'Feed.Done', to: 'a.go' }, { from: 'Bad.', to: 'B.Go' }],
    })
    expect(result.ok ? [] : result.errors).toEqual([
      expect.stringContaining('already attached'), expect.stringContaining('requires a part id and a PROGRAM type'),
      expect.stringContaining('repeats input'), expect.stringContaining('must name an output and an input'),
    ])
  })

  it('names each malformed field, and where it sits in its document', () => {
    const result = validateController(
      { tasks: [{ name: '1st', intervalMs: 0.5, priority: -1 }], programs: [{ name: 'A', type: 'P', task: 'no spaces' }] },
      'scenes[0].controller',
    )
    expect(result.ok).toBe(false)
    expect(result.ok ? [] : result.errors).toEqual([
      expect.stringMatching(/^scenes\[0\]\.controller\.tasks\[0\]\.name must be an identifier/),
      expect.stringMatching(/^scenes\[0\]\.controller\.tasks\[0\]\.intervalMs must be a whole number of milliseconds/),
      expect.stringMatching(/^scenes\[0\]\.controller\.tasks\[0\]\.priority must be a whole number, 0 or more/),
      expect.stringMatching(/^scenes\[0\]\.controller\.programs\[0\]\.task must name a task/),
    ])
  })

  it('refuses something that is not a table', () => {
    expect(validateController([]).ok).toBe(false)
    expect(validateController({ tasks: [] }).ok).toBe(false) // `programs` is required
  })

  it('leaves whether the named task and PROGRAM exist to the checker', () => {
    expect(validateController({ tasks: [], programs: [{ name: 'A', type: 'NotWrittenYet', task: 'Missing' }] }).ok).toBe(true)
  })

  it('compares two tables by what they say', () => {
    const table = { tasks: [{ name: 'T', intervalMs: 5, priority: 0 }], programs: [] }
    expect(sameController(table, structuredClone(table))).toBe(true)
    expect(sameController(table, { ...table, tasks: [{ name: 'T', intervalMs: 6, priority: 0 }] })).toBe(false)
    expect(sameController(table, null)).toBe(false)
    expect(sameController(null, undefined)).toBe(true)
  })
})

describe('a wall clock an earlier version kept on the table (controller.wallClock)', () => {
  it('is dropped on load like any field the table does not know, so an older document still loads', () => {
    const table = { tasks: [], programs: [{ name: 'Main' }] }
    expect(validateController({ ...table, wallClock: { sync: false, start: '2026-01-01T08:00:00' } })).toEqual({ ok: true, controller: table })
  })
})

describe('machine interfaces in a controller table', () => {
  const physical = { anchor: 'belt', position: [1, 2, 3], rotation: [0.1, 0.2, 0.3], direction: 'out', kind: 'conveyor', width: 0.6, products: ['box', 'tote'] }
  const signal = { name: 'Ready', variable: 'ReadyForItem', peer: 'CanSend' }
  const port = { name: 'Lane 1', physical, protocol: 'example', signals: [signal] }
  const machine = { name: 'A', type: 'Transfer', machineRoot: 'cell', ports: [port] }
  const connection = { id: 'join-1', a: { root: 'cell', port: 'Lane 1' }, b: { root: 'packer', port: 'In' }, physical: true, logical: true }
  const link = { from: 'A.ReadyForItem', to: 'B.Start', connection: 'join-1' }
  const table = { tasks: [], programs: [machine], links: [link], connections: [connection] }

  it('retains indexed settings, ports and links and refuses malformed subscripts', () => {
    const settings = [{ name: 'Bias', kind: 'number', default: 2, value: 3, targets: [{ kind: 'plc', variable: 'Rx[65536]' }] }]
    const indexed = (variable: string) => ({ ...table,
      programs: [{ ...machine, parameters: settings, ports: [{ ...port, signals: [{ ...signal, variable }] }] }],
      devices: [{ name: 'Cell', scanMs: 10, source: '', tasks: [], programs: [{ name: 'B', type: 'Station' }] }],
      links: [{ ...link, from: 'A.' + variable, to: 'Cell::B.Commands[65536]' }],
    })
    const valid = indexed('Tx[-1].Motor.Ready')
    expect(validateController(valid)).toEqual({ ok: true, controller: valid })
    for (const malformed of ['Tx[]', 'Tx[+1]', 'Tx[-0]', 'Tx[01]', 'Tx[1].', 'Tx[1e3]', 'Tx[0x1]']) {
      expect(validateController(indexed(malformed)).ok).toBe(false)
    }
  })

  it('keeps explicit project ownership, PLC identifiers and transport time across validation', () => {
    for (const machinePlc of [null, 'FeedPLC']) {
      const saved = { ...table, programs: [{ ...machine, machinePlc }], connections: [{ ...connection, delayMs: 55 }] }
      expect(validateController(saved)).toEqual({ ok: true, controller: saved })
    }
    for (const delayMs of [0.5, 60001, NaN, -1, '2']) {
      expect(validateController({ ...table, connections: [{ ...connection, delayMs }] }).ok).toBe(false)
    }
    for (const program of [
      { ...machine, machinePlc: '1 bad' },
      { ...machine, machinePlc: 'Virtual', plc: 'Named' },
      { ...machine, machinePlc: 'Virtual', task: 'External' },
      { name: 'Main', machinePlc: 'Other' },
    ]) {
      const tasks = [{ name: 'External', plc: 'Named', intervalMs: 10, priority: 1 }]
      expect(validateController({ tasks, programs: [program] }).ok).toBe(false)
    }
  })

  it('copies all nested values, strips unknown fields and leaves reference resolution to the assembly check', () => {
    const result = validateController({
      ...table, links: [{ ...link, ignored: 2 }],
      programs: [{ ...machine, ports: [{ ...port, ignored: 2, physical: { ...physical, ignored: 3 }, signals: [{ ...signal, ignored: 4 }] }] }],
      connections: [{ ...connection, a: { ...connection.a, other: 2 }, ignored: 3 }],
    })
    if (!result.ok) throw new Error(result.errors.join('\n'))
    expect(result.controller).toEqual(table)
    const copy = result.controller.programs[0]!.ports![0]!
    expect(copy.signals![0]).not.toBe(signal)
    expect(copy.physical!.position).not.toBe(physical.position)
    expect(copy.physical!.rotation).not.toBe(physical.rotation)
    expect(copy.physical!.products).not.toBe(physical.products)
    expect(result.controller.connections![0]!.b).not.toBe(connection.b)
  })

  it('accepts physical and logical ports separately and omits empty arrays', () => {
    const ports = [{ name: 'In', physical }, { name: 'Line', signals: [signal] }]
    const programs = [{ ...machine, ports }, { name: 'Main' }]
    expect(validateController({ programs, connections: [], links: [] })).toEqual({ ok: true, controller: { tasks: [], programs } })
  })

  it.each([
    { position: [0, 1] }, { position: [0, '1', 2] }, { rotation: [0, NaN, 0] }, { rotation: [0, 1, 2, 3] },
    { direction: 'side' }, { width: -1 }, { width: Infinity }, { anchor: '' }, { kind: ' ' },
    { products: 'box' }, { products: ['box', 'BOX'] }, { products: [null] },
  ])('reports the path to a malformed physical value %j', (change) => {
    const ports = [{ name: 'In', physical: { ...physical, ...change } }]
    const result = validateController({ programs: [{ ...machine, ports }] })
    expect(result.ok ? [] : result.errors).toContainEqual(expect.stringContaining('controller.programs[0].ports[0].physical.'))
  })

  it.each([
    [port, { ...port, name: 'lane 1' }], [{ name: 'Empty' }], [{ ...port, name: '' }],
    [{ ...port, signals: [signal, { ...signal, name: 'ready' }] }], [{ ...port, signals: [{ ...signal, variable: 'A.Run' }] }],
    [{ ...port, protocol: '' }], [{ ...port, signals: [{ ...signal, peer: 1 }] }], [{ ...port, signals: 'Run' }],
  ])('refuses malformed ports and ambiguous names %#', (...ports) => {
    expect(validateController({ programs: [{ ...machine, ports }] }).ok).toBe(false)
  })

  it('rejects malformed links, repeated connection ids and ports on unattached programs', () => {
    for (const patch of [
      { connections: [connection, { ...connection, id: 'JOIN-1' }] },
      { connections: [{ ...connection, a: { root: 'cell' } }] },
      { connections: [{ ...connection, b: connection.a }] },
      { connections: [{ ...connection, physical: false, logical: false }] },
      { connections: [{ ...connection, logical: 'yes' }] },
      { links: [{ ...link, connection: '' }] },
      { programs: [{ ...machine, machineRoot: undefined }] },
    ]) expect(validateController({ ...table, ...patch }).ok).toBe(false)
  })
})
