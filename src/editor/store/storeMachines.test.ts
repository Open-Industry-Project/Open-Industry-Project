import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Controller } from '../../core/controller'
import { PACKAGE_FORMAT, type PartPackage } from '../../core/parts/partPackage'
import { registerPackage, unregisterPackage } from '../../core/parts/partRegistry'
import { createPart, createSdkPart } from '../../core/scene/scene'
import { SCENE_VERSION, type PartInstance } from '../../core/types'
import { EditorStore } from './store'
import { aliasesBeforeDuplicate, planPartCopies } from './storeMachines'

const device: PartPackage = {
  format: PACKAGE_FORMAT,
  id: 'test.machine-drive',
  name: 'Drive',
  behavior: 'definePart({ step() {} })',
  geometry: { kind: 'drawn', bounds: { length: 2, width: 1, top: 1 } },
  params: {
    run: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Feed.Run' },
    eye: { type: 'tag', dir: 'out', stType: 'BOOL', default: '' },
    host: { type: 'partRef', default: 'cell' },
  },
}

const source = `PROGRAM Feeder
VAR_INPUT Eye, Start : BOOL; END_VAR
VAR_OUTPUT Run, Ready : BOOL; END_VAR
Run := Start AND NOT Eye;
Ready := Eye;
END_PROGRAM`
const task = { name: 'Scan', intervalMs: 20, priority: 1 }
const instance = { name: 'Feed', type: 'Feeder', task: 'Scan', machineRoot: 'cell' }

beforeAll(() => { registerPackage(device) })
afterAll(() => { unregisterPackage(device.id) })

function machineStore(extra: PartInstance[] = [], controller: Controller = { tasks: [task], programs: [instance] }) {
  const cell = { ...createPart('group', 'cell', [0, 0, 0]), parent: 'line', name: 'Feeder' }
  const drive = createSdkPart(device, 'drive', [0, 1, 0])
  drive.parent = cell.id
  drive.params.eye = 'Feed.Eye'
  delete drive.params.run
  delete drive.params.host
  const line = createPart('group', 'line', [0, 0, 0])
  const store = new EditorStore({ version: SCENE_VERSION, parts: [drive, cell, line, ...extra] })
  store.loadStProgram(source, { controller, persist: false })
  store.select(cell.id)
  return store
}

describe('attached machines in the scene tree', () => {
  it('keeps bare array bases and wired cells when a copy removes the sole instance aliases', async () => {
    const bank: PartPackage = {
      ...device, id: 'test.machine-bank',
      params: { gates: { type: 'tag', dir: 'in', stType: 'BOOL', length: 10000, default: 'Gates' } },
    }
    registerPackage(bank)
    try {
      const array = createSdkPart(bank, 'array', [0, 1, 2])
      delete array.params.gates
      const cell = createSdkPart(device, 'single', [0, 1, 3])
      cell.params.run = 'Gates[9999]'
      const store = machineStore([array, cell])
      store.loadStProgram(source.replace('Run, Ready : BOOL;', 'Run, Ready : BOOL; Gates : ARRAY[0..9999] OF BOOL;'), {
        controller: { tasks: [task], programs: [instance] }, persist: false,
      })
      const state = store.getState()
      const plan = await planPartCopies(state.scene.parts, state.controller, ['cell'], { offset: [0, 0, 5] }, async tags => {
        const aliases = await aliasesBeforeDuplicate(state, tags)
        expect(aliases.has('Gates[9876]')).toBe(false)
        return aliases
      })
      expect(plan.originals.at(-2)?.params).toEqual({ gates: 'Feed.Gates' })
      expect(plan.originals.at(-1)?.params).toMatchObject({ run: 'Feed.Gates[9999]' })
      expect(array.params).toEqual({})
    } finally {
      unregisterPackage(bank.id)
    }
  })

  it('plans independent copies at an explicit offset, including defaults, aliases and port anchors', async () => {
    const remote = createSdkPart(device, 'remote', [0, 1, 3])
    remote.params.run = 'Run'
    const machine = { ...instance, ports: [{
      name: 'Outfeed',
      physical: { kind: 'conveyor', anchor: 'drive', position: [1, 0, 0], rotation: [0, 0, 0], direction: 'out' },
      signals: [{ name: 'Done', variable: 'Ready' }],
    }] } satisfies Controller['programs'][number]
    const state = machineStore([remote], { tasks: [task], programs: [machine] }).getState()
    const plan = await planPartCopies(state.scene.parts, state.controller, ['cell'], { offset: [1, 0, 5], idSuffix: '-twin' }, () => aliasesBeforeDuplicate(state))
    expect(plan.controller?.programs[1]).toMatchObject({
      name: 'Feed_2', type: 'Feeder', task: 'Scan', machineRoot: 'cell-twin',
      ports: [{ physical: { anchor: 'drive-twin' }, signals: machine.ports[0]!.signals }],
    })
    expect(plan.originals.at(-1)?.params).toMatchObject({ run: 'Feed.Run' })
    expect(plan.result.copies[0]).toMatchObject({ id: 'drive-twin', position: [1, 1, 5], parent: 'cell-twin', params: { run: 'Feed_2.Run', eye: 'Feed_2.Eye', host: 'cell-twin' } })
    expect(plan.result.tags).toContainEqual(expect.objectContaining({ tag: 'Feed_2.Eye', from: 'Feed.Eye' }))
    expect(plan.result.clashes).toEqual([])
    expect(plan.result.shared).toEqual([])
    expect(state.scene.parts.at(-1)?.params).toMatchObject({ run: 'Run' })
    expect(machine.ports[0]!.physical.anchor).toBe('drive')
  })

  it('duplicates a subtree, its wiring and its instance in one undo step', () => {
    const store = machineStore()
    const before = store.getState()
    store.duplicateSelection()
    const after = store.getState()
    const [root] = after.selectedIds
    expect(root).not.toBe(instance.machineRoot)
    expect(after.controller?.programs).toEqual([instance, { ...instance, name: 'Feed_2', machineRoot: root }])
    expect(after.scene.parts.at(-1)).toMatchObject({ id: root, parent: 'line', name: 'Feeder 2' })
    expect(after.scene.parts.at(-2)).toMatchObject({ parent: root, params: { run: 'Feed_2.Run', eye: 'Feed_2.Eye' } })
    expect(after.scene.parts[0]!.params).toEqual({ eye: 'Feed.Eye' })
    expect(after.stProgram).toBe(source)
    store.undo()
    expect(store.getState().scene).toEqual(before.scene)
    expect(store.getState().controller).toEqual(before.controller)
    expect(store.canUndo).toBe(false)
    store.redo()
    expect(store.getState().scene).toEqual(after.scene)
    expect(store.getState().controller).toEqual(after.controller)
  })

  it('duplicates all machines under a selected ancestor without copying line connections', () => {
    const second = { ...createPart('group', 'second', [4, 0, 0]), parent: 'line' }
    const links = [{ from: 'Feed.Ready', to: 'Feed_2.Start' }]
    const store = machineStore([second], {
      tasks: [task], programs: [instance, { ...instance, machineRoot: second.id, name: 'Feed_2' }], links,
    })
    store.select('line')
    store.duplicateSelection()
    const { scene, selectedIds, controller } = store.getState()
    expect(controller?.programs.map((p) => p.name)).toEqual(['Feed', 'Feed_2', 'Feed_3', 'Feed_4'])
    expect(controller?.links).toEqual(links)
    for (const p of controller!.programs.slice(2)) {
      expect(scene.parts.find((part) => part.id === p.machineRoot)?.parent).toBe(selectedIds[0])
    }
  })

  it('copies a grouped pair through the CLI path, keeping internal links, independent tasks and fresh PLCs', async () => {
    const second = { ...createPart('group', 'second', [4, 0, 0]), parent: 'line' }
    const port = { name: 'Signals', signals: [{ name: 'Ready', variable: 'Ready' }] }
    const a = { ...instance, machinePlc: 'FirstPLC', ports: [port] }
    const b = { ...instance, name: 'Send', machineRoot: 'second', machinePlc: 'SecondPLC',
      ports: [{ name: 'Signals', signals: [{ name: 'Ready', variable: 'Start' }] }] }
    const link = { from: 'Feed.Ready', to: 'Send.Start', connection: 'join-1' }
    const connection = {
      id: 'join-1', a: { root: 'cell', port: 'Signals' }, b: { root: 'second', port: 'Signals' },
      physical: false, logical: true, delayMs: 15,
    }
    const state = machineStore([second], {
      tasks: [task], programs: [a, b], links: [link], connections: [connection],
    }).getState()
    const duplicate = (ids: string[]) => planPartCopies(state.scene.parts, state.controller, ids, { offset: [0, 0, 5], idSuffix: '-twin' }, () => aliasesBeforeDuplicate(state))
    const { controller: grouped } = await duplicate(['line'])
    expect(grouped!.links).toEqual([link, { from: 'Feed_2.Ready', to: 'Send_2.Start', connection: 'join-2' }])
    expect(grouped!.connections?.[1]).toMatchObject({ id: 'join-2', delayMs: 15, a: { root: 'cell-twin' }, b: { root: 'second-twin' } })
    expect(grouped!.programs.slice(2).map((p) => p.machinePlc)).toEqual(['FirstPLC_2', 'SecondPLC_2'])
    expect(grouped!.tasks.map((t) => t.intervalMs)).toEqual([20, 20, 20])
    const { controller: separate } = await duplicate(['cell', 'second'])
    expect(separate!.links).toEqual([link])
    expect(separate!.connections).toEqual([connection])
  })

  it('skips instance names already taken by line wiring', () => {
    const readout = createPart('annotation', 'display', [0, 1, 0])
    if (readout.type !== 'annotation') throw new Error('Expected an annotation')
    readout.params.tag = 'feed_2.Run'
    const store = machineStore([readout])
    store.duplicateSelection()
    expect(store.getState().controller?.programs.at(-1)?.name).toBe('Feed_3')
  })

  it('preserves bare aliases on devices outside the selection', async () => {
    const remote = createSdkPart(device, 'remote', [4, 1, 0])
    remote.params.run = 'Run'
    const store = machineStore([remote])
    store.duplicateSelection()
    await vi.waitFor(() => expect(store.getState().controller?.programs).toHaveLength(2))
    expect(store.getState().scene.parts[3]!.params).toMatchObject({ run: 'Feed.Run' })
    store.undo()
    expect(store.getState().scene.parts[3]!.params).toMatchObject({ run: 'Run' })
  })

  it('abandons a pending alias check when the selection changes', async () => {
    const remote = createSdkPart(device, 'remote', [4, 1, 0])
    remote.params.run = 'Run'
    const store = machineStore([remote])
    const before = store.getState()
    store.duplicateSelection()
    store.select('remote')
    await vi.waitFor(() => expect(store.getState().viewportHint?.text).toMatch(/changed/))
    expect(store.getState().scene).toBe(before.scene)
    expect(store.canUndo).toBe(false)
  })

  it('does not leave the old machine running when its parent is deleted, and keeps unrelated links', () => {
    const keep = { from: 'FeedX.Run', to: 'Other.Start' }
    const links = [{ from: 'FEED.Ready', to: 'FeedX.Start' }, { from: 'Other.Ready', to: 'feed.Start' }, keep]
    const rest = [{ name: 'FeedX', type: 'Feeder', task: 'Scan' }, { name: 'Other', type: 'Feeder', task: 'Scan' }]
    const store = machineStore([], { tasks: [task], programs: [instance, ...rest], links })
    const before = store.getState()
    store.select('line')
    store.deleteSelection()
    expect(store.getState().scene.parts).toEqual([])
    expect(store.getState().controller).toEqual({ tasks: [task], programs: rest, links: [keep] })
    expect(store.getState().stProgram).toBe(source)
    store.undo()
    expect(store.getState().scene).toEqual(before.scene)
    expect(store.getState().controller).toEqual(before.controller)
    expect(store.canUndo).toBe(false)
  })

  it('keeps an explicit empty schedule when the last instance goes', () => {
    const store = machineStore()
    store.deleteSelection()
    expect(store.getState().controller).toEqual({ tasks: [task], programs: [] })
    expect(store.getState().stProgram).toBe(source)
  })

  it('refuses clipboard and transient copies without deleting an attempted cut', () => {
    const store = machineStore()
    const before = store.getState()
    store.copySelection()
    expect(store.getState().viewportHint?.text).toMatch(/Duplicate/)
    store.cutSelection()
    expect(store.duplicateSelectionDetached()).toBeNull()
    store.select('drive')
    store.cutSelection()
    expect(store.getState().scene).toBe(before.scene)
    expect(store.getState().controller).toBe(before.controller)
    expect(store.canUndo).toBe(false)
  })

  it('refuses an old clipboard that would silently connect a second drive to the machine', () => {
    const from = new EditorStore({ version: SCENE_VERSION, parts: [createSdkPart(device, 'old', [0, 0, 0])] })
    from.select('old')
    from.copySelection()
    const store = machineStore()
    store.paste()
    expect(store.getState().scene.parts).toHaveLength(3)
    expect(store.getState().viewportHint?.text).toMatch(/Duplicate/)
    expect(store.canUndo).toBe(false)
  })
})
