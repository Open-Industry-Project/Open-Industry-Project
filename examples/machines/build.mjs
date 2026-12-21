// Run from the repository root with node examples/machines/build.mjs.
import { readFileSync, writeFileSync } from 'node:fs'
import { declareBuiltIns } from '../../scripts/lib/builtIns.mjs'
import { lockDownForParts } from '../../scripts/lib/cliLockdown.mjs'
import { createServer } from '../../scripts/lib/cliVite.mjs'

const file = (name) => new URL(name, import.meta.url)
const code = (type) => readFileSync(file(type + '.st'), 'utf8').replaceAll('\r\n', '\n')
const deck = 0.8
const width = 0.8
const length = 3

const group = (name) => ({
  id: 'cell', name, type: 'group', position: [length / 2, deck, 0], rotationY: 0, grouped: true, params: {},
})
const part = (id, name, kind, position, params, rotationY = 0) => ({
  type: 'part', id, name, packageId: 'oip.' + kind, position, rotationY, params, parent: 'cell',
})
const belt = (name) => part('drive', name, 'belt-conveyor', [0, deck, 0], {
  width, standHeight: deck, speed: 0.8, segments: [[length, 0]], runTag: 'RunBelt',
})
const eye = (name, x, tag) => part('eye', name, 'diffuse-sensor', [x, deck - 0.02, width / 2 + 0.057], {
  mode: 'retro', maxRange: 0.85, tag,
}, Math.PI)

const feeder = [
  group('Feeder'), belt('Staging belt'),
  part('supply', 'Supply', 'box-spawner', [0.45, deck + 0.45, 0], {
    length: 0.5, width: 0.35, height: 0.3, release: 'enable', runTag: 'Feed', countTag: 'Supplied',
  }),
  eye('Stage eye', 2.35, 'StageEye'),
]
const receiver = [
  group('Receiver'), belt('Discharge belt'), eye('Exit eye', 1.85, 'ExitEye'),
  part('hold', 'Hold discharge', 'push-button', [1.55, deck - 0.12, width / 2 + 0.04],
    { tag: 'Hold', text: 'HOLD', momentary: false, buttonColor: '#e87918' }),
  part('outlet', 'Discharge counter', 'despawner', [2.8, deck, 0],
    { length: 0.3, width, height: 0.6, countTag: 'Discharged', showReadout: true }),
]

function offlineTest() {
  return {
    name: 'Stop and restart the receiver PLC',
    duration: 15,
    actions: [
      { at: 0.5, type: 'controlMachinePlc', name: 'Receiver', action: 'stop' },
      { at: 5, type: 'controlMachinePlc', name: 'Receiver', action: 'restart' },
    ],
    checks: [
      { tag: 'Feeder.ReadyToReceive', at: 0.3, equals: true },
      { tag: 'Feeder.ReadyToReceive', from: 1, until: 4.9, always: true, equals: false },
      { tag: 'Feeder.Waiting', from: 3, until: 4.9, always: true, equals: true },
      { tag: 'Feeder.Released', at: 4.9, equals: 0 },
      { tag: 'Receiver.TransferAccepted', from: 5, within: 6, eventually: true, equals: true },
      { tag: 'Receiver.Discharged', from: 5, eventually: true, min: 2 },
    ],
  }
}

function holdTest(button) {
  const count = (x) => ({ count: { zone: { min: [x - 0.4, deck, -0.35], max: [x + 0.4, deck + 0.5, 0.35] } } })
  return {
    name: 'Hold discharge and release',
    duration: 18,
    uses: [{ at: 4, part: button }, { at: 10, part: button }],
    checks: [
      { eventually: true, within: 4, tag: 'Receiver.TransferAccepted', equals: true },
      { always: true, from: 7, until: 9.8, tag: 'Receiver.Blocked', equals: true },
      { always: true, from: 7, until: 9.8, tag: 'Receiver.ReadyToReceive', equals: false },
      { always: true, from: 7, until: 9.8, tag: 'Feeder.Waiting', equals: true },
      { always: true, from: 7, until: 9.8, tag: 'Feeder.RunBelt', equals: false },
      { always: true, from: 7, until: 9.8, probe: count(2.2), equals: 1 },
      { always: true, from: 7, until: 9.8, probe: count(4.7), equals: 1 },
      { always: true, from: 7, until: 9.8, tag: 'Receiver.Discharged', equals: 0 },
      { eventually: true, from: 10, until: 12.5, tag: 'Feeder.RunBelt', equals: true },
      { eventually: true, from: 10, probe: { passed: { zone: { min: [3.3, deck, -0.35], max: [3.7, deck + 0.5, 0.35] } } }, min: 2 },
      { eventually: true, from: 10, tag: 'Receiver.Discharged', min: 2 },
    ],
  }
}

const vite = await createServer({ logLevel: 'error' })
try {
  await lockDownForParts(vite)
  await declareBuiltIns(vite)
  const load = (name) => vite.ssrLoadModule('/src/' + name + '.ts')
  const { SCENE_VERSION } = await load('core/types/index')
  const { PROJECT_VERSION, missingLibraryCopies } = await load('core/project/project')
  const { machineSignals } = await load('core/scene/machineLayout')
  const { EditorStore } = await load('editor/store/store')
  const { attachMachine, exportMachine, importMachine } = await load('editor/program/machines')
  const { saveMachineParameter } = await load('editor/program/machineParameters')
  const { suggestPhysicalPort } = await load('core/scene/machinePorts')
  const { materialTransferSignals, saveMachinePort, connectMachines } = await load('editor/program/machineInterfaces')
  const { projectToOipBytes } = await load('core/project/projectArchive')
  const { FOLDER_OPTIONS } = await load('editor/project/folderOptions')
  const { runProjectTest } = await load('editor/project/projectTestRunner')
  const { default: initContacts } = await load('sim/contactModule')

  function project(name, parts) {
    const store = new EditorStore()
    store.loadProject({
      version: PROJECT_VERSION, name, scene: { version: SCENE_VERSION, parts },
      packages: missingLibraryCopies([], [parts]), stScanMs: 10,
    })
    return store
  }
  async function machine(name, type, parts, direction) {
    const store = project(name, parts)
    const mapping = new Map(machineSignals(parts).map(({ tag }) => [tag, tag]))
    await attachMachine(store, 'cell', { name, source: code(type) }, mapping)
    const physical = suggestPhysicalPort(parts, 'cell', 'drive', direction)
    await saveMachinePort(store, 'cell', {
      name: direction === 'out' ? 'Outfeed' : 'Infeed',
      protocol: 'material-transfer',
      physical: { ...physical, products: ['oip.box'] },
      signals: materialTransferSignals(direction).map(({ name }) => ({ name, variable: name })),
    })
    await saveMachineParameter(store, 'cell', {
      name: 'Belt speed', kind: 'number', unit: 'm/s', min: 0.1, max: 3, value: 0.8, default: 0.8,
      targets: [{ kind: 'part', part: 'drive', key: 'speed' }],
    })
    if (direction === 'out') {
      await saveMachineParameter(store, 'cell', {
        name: 'Belt length', kind: 'number', unit: 'm', min: 2, max: 12, value: length, default: length,
        targets: [
          { kind: 'part', part: 'drive', key: 'segments', row: 0, column: 0 },
          { kind: 'position', part: 'eye', axis: 'x', scale: 1, offset: 2.35 - length / 2 - length },
          { kind: 'port', port: 'Outfeed', axis: 'x', scale: 1, offset: physical.position[0] - length },
        ],
      })
      await saveMachineParameter(store, 'cell', {
        name: 'Automatic feed', kind: 'boolean', value: true, default: true,
        targets: [{ kind: 'plc', variable: 'AutoFeed' }],
      })
    }
    return exportMachine(store.getState(), 'cell')
  }

  const supply = await machine('Feeder', 'StageCarton', feeder, 'out')
  const discharge = await machine('Receiver', 'ReceiveCarton', receiver, 'in')
  const line = project('Carton transfer', [])
  const a = await importMachine(line, supply)
  const b = await importMachine(line, discharge)
  await connectMachines(line, {
    a: { root: a.machineRoot, port: 'Outfeed' }, b: { root: b.machineRoot, port: 'Infeed' },
    logical: true, physical: true,
  })
  const button = line.getState().scene.parts.find((p) => p.packageId === 'oip.push-button')
  const specs = [holdTest(button.id), offlineTest()]
  for (const spec of specs) line.saveProjectTest(spec)
  const assembly = line.snapshotProject()
  const contacts = await initContacts()
  for (const spec of specs) {
    const result = runProjectTest(contacts, assembly, spec)
    if (!result.ok) throw new Error(result.checks.filter((c) => !c.ok).map((c) => c.detail).join('\n'))
  }
  writeFileSync(file('Feeder.oipmachine'), supply)
  writeFileSync(file('Receiver.oipmachine'), discharge)
  writeFileSync(file('CartonTransfer.oip'), await projectToOipBytes(assembly, FOLDER_OPTIONS))
} finally {
  await vite.close()
}
