// Smoke test for opcUaIo.cjs - the node-opcua half of an OPC UA link. Runs with plain Node (no Electron):
// `node apps/desktop/opcUaIo.test.cjs`. The mapping (which tag is which node) is tested in
// src/core/io/opcUa.test.ts. Here a real node-opcua server tests the service calls: connect, browse,
// describe, a write-then-read cycle, the PLC going away, a server that refuses an unsecured client, and one
// element of an array read and written by index range.

const assert = require('node:assert/strict')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { OPCUAServer } = require('node-opcua-server')
const { OPCUACertificateManager } = require('node-opcua-certificate-manager')
const { ApplicationType, DataType, MessageSecurityMode, SecurityPolicy, VariantArrayType } = require('node-opcua-client')
const { OpcUaLink } = require('./opcUaIo.cjs')

/** A PLC-like server: PLC_PRG.Eye, .Run and .Speed, running `Run := NOT Eye` on every write of Eye. */
async function plc(port, pki, secure = false, discovery = false) {
  const server = new OPCUAServer({
    port,
    ...(discovery ? { serverInfo: { applicationType: ApplicationType.DiscoveryServer, applicationName: { text: 'Test LDS' } } } : {}),
    serverCertificateManager: new OPCUACertificateManager({ rootFolder: join(pki, `server-${port}`) }),
    securityPolicies: [secure ? SecurityPolicy.Basic256Sha256 : SecurityPolicy.None],
    securityModes: [secure ? MessageSecurityMode.SignAndEncrypt : MessageSecurityMode.None],
    allowAnonymous: true,
  })
  await server.initialize()
  const ns = server.engine.addressSpace.getOwnNamespace()
  const prg = ns.addObject({ organizedBy: server.engine.addressSpace.rootFolder.objects, browseName: 'PLC_PRG' })
  const eye = ns.addVariable({ componentOf: prg, browseName: 'Eye', dataType: 'Boolean', value: { dataType: 'Boolean', value: false } })
  const run = ns.addVariable({ componentOf: prg, browseName: 'Run', dataType: 'Boolean', value: { dataType: 'Boolean', value: true } })
  ns.addVariable({ componentOf: prg, browseName: 'Speed', dataType: 'Float', value: { dataType: 'Float', value: 0.5 } })
  eye.on('value_changed', (dv) => run.setValueFromSource({ dataType: 'Boolean', value: !dv.value.value }))
  await server.start()
  return server
}

/** A server with `objects` objects under Objects, each holding the Int32s `names`, and the given capabilities. */
async function crowded(port, pki, objects, names, serverCapabilities) {
  const server = new OPCUAServer({
    port,
    serverCertificateManager: new OPCUACertificateManager({ rootFolder: join(pki, `server-${port}`) }),
    securityPolicies: [SecurityPolicy.None],
    securityModes: [MessageSecurityMode.None],
    allowAnonymous: true,
    serverCapabilities,
  })
  await server.initialize()
  const ns = server.engine.addressSpace.getOwnNamespace()
  for (let i = 0; i < objects; i++) {
    const o = ns.addObject({ organizedBy: server.engine.addressSpace.rootFolder.objects, browseName: `M${i}` })
    for (const name of names) ns.addVariable({ componentOf: o, browseName: name, dataType: 'Int32', value: { dataType: 'Int32', value: 0 } })
  }
  await server.start()
  return server
}

/** A server whose Main holds variables of types a PLC defines or the standard derives: none is a built-in itself. */
async function ownTypes(port, pki) {
  const server = new OPCUAServer({
    port,
    serverCertificateManager: new OPCUACertificateManager({ rootFolder: join(pki, `server-${port}`) }),
    securityPolicies: [SecurityPolicy.None],
    securityModes: [MessageSecurityMode.None],
    allowAnonymous: true,
  })
  await server.initialize()
  const ns = server.engine.addressSpace.getOwnNamespace()
  const main = ns.addObject({ organizedBy: server.engine.addressSpace.rootFolder.objects, browseName: 'Main' })
  const add = (browseName, dataType, value) => ns.addVariable({ componentOf: main, browseName, dataType, value })
  // an IEC ENUM gets a type of its own; an alias (TYPE T_Speed : INT; END_TYPE) a subtype of Int16
  add('Mode', ns.addEnumerationType({ browseName: 'E_Mode', enumeration: ['Off', 'Auto', 'Manual'] }), { dataType: DataType.Int32, value: 1 })
  add('Speed', ns.createDataType({ browseName: 'T_Speed', subtypeOf: 'Int16', isAbstract: false }), { dataType: DataType.Int16, value: 5 })
  add('Delay', 'Duration', { dataType: DataType.Double, value: 250 })
  add('Level', 'Number', { dataType: DataType.Float, value: 0.5 })
  add('Count', 'Int64', { dataType: DataType.Int64, arrayType: VariantArrayType.Scalar, value: [0, 7] })
  add('Label', 'String', { dataType: DataType.String, value: 'A-100' })
  add('Blank', 'String', { dataType: DataType.String, value: null })
  await server.start()
  return server
}

/**
 * A server holding arrays the way the library itself holds them, with nothing of this app's server in it: Main.Lanes
 * (four Booleans) and Main.Counts (five Int16s) each one node, Main.Grid two by three, Main.Level an array under an
 * abstract type, and Main.Stops with a node per element under it.
 */
async function withArrays(port, pki) {
  const server = new OPCUAServer({
    port,
    serverCertificateManager: new OPCUACertificateManager({ rootFolder: join(pki, `server-${port}`) }),
    securityPolicies: [SecurityPolicy.None],
    securityModes: [MessageSecurityMode.None],
    allowAnonymous: true,
  })
  await server.initialize()
  const ns = server.engine.addressSpace.getOwnNamespace()
  const main = ns.addObject({ organizedBy: server.engine.addressSpace.rootFolder.objects, browseName: 'Main' })
  const array = (browseName, dataType, type, value, dims = [value.length]) =>
    ns.addVariable({
      componentOf: main,
      browseName,
      dataType,
      valueRank: dims.length,
      arrayDimensions: dims,
      value: { dataType: type, arrayType: dims.length === 1 ? VariantArrayType.Array : VariantArrayType.Matrix, ...(dims.length > 1 && { dimensions: dims }), value },
    })
  array('Lanes', 'Boolean', DataType.Boolean, [false, true, false, false])
  array('Counts', 'Int16', DataType.Int16, Int16Array.of(10, 11, 12, 13, 14))
  array('Grid', 'Int16', DataType.Int16, Int16Array.of(0, 1, 2, 10, 11, 12), [2, 3])
  array('Level', 'Number', DataType.Float, Float32Array.of(0.5, 1.5))
  const stops = array('Stops', 'Boolean', DataType.Boolean, [false, false])
  for (const i of [0, 1]) ns.addVariable({ componentOf: stops, browseName: `Stops[${i}]`, dataType: 'Boolean', value: { dataType: 'Boolean', value: i === 1 } })
  await server.start()
  return server
}

/**
 * A server laid out as a controller with more than a PLC: DeviceSet.PLC.Programs.Main holds Eye and Run, and beside it
 * DeviceSet.Cnc holds an axis. Under Twins are two folders whose names differ only in case. Returns the Programs NodeId.
 */
async function layered(port, pki) {
  const server = new OPCUAServer({
    port,
    serverCertificateManager: new OPCUACertificateManager({ rootFolder: join(pki, `server-${port}`) }),
    securityPolicies: [SecurityPolicy.None],
    securityModes: [MessageSecurityMode.None],
    allowAnonymous: true,
  })
  await server.initialize()
  const ns = server.engine.addressSpace.getOwnNamespace()
  const folder = (parent, browseName) => ns.addFolder(parent, { browseName })
  const bool = (parent, browseName) => ns.addVariable({ componentOf: parent, browseName, dataType: 'Boolean', value: { dataType: 'Boolean', value: false } })
  const devices = folder(server.engine.addressSpace.rootFolder.objects, 'DeviceSet')
  const programs = folder(folder(devices, 'PLC'), 'Programs')
  const main = folder(programs, 'Main')
  bool(main, 'Eye')
  bool(main, 'Run')
  bool(folder(folder(devices, 'Cnc'), 'Axis1'), 'Enabled')
  const twins = folder(server.engine.addressSpace.rootFolder.objects, 'Twins')
  folder(twins, 'Cell')
  folder(twins, 'CELL')
  await server.start()
  return { server, programs: programs.nodeId.toString() }
}

async function main() {
  const pki = mkdtempSync(join(tmpdir(), 'oip-opcua-'))
  const server = await plc(48411, pki)
  try {
    // 1. connect, browse: the program's variables and nothing of the server's own model
    let closedWhy = null
    const link = new OpcUaLink(join(pki, 'client'), (why) => (closedWhy = why))
    assert.deepEqual(await link.connect('opc.tcp://127.0.0.1:48411'), { error: '' })
    const { variables, truncated } = await link.browse()
    assert.equal(truncated, false)
    const paths = variables.map((v) => v.path.join('.')).sort()
    assert.deepEqual(paths, ['PLC_PRG.Eye', 'PLC_PRG.Run', 'PLC_PRG.Speed'])
    const id = (name) => variables.find((v) => v.path.at(-1) === name).nodeId

    // 2. describe: types and access, as the app binds against them
    const nodes = await link.describe([id('Eye'), id('Speed')])
    assert.deepEqual(nodes, [
      { dataType: 'ns=0;i=1', builtin: 1, access: 3, rank: -1, dims: [] },
      { dataType: 'ns=0;i=10', builtin: 10, access: 3, rank: -1, dims: [] },
    ])

    // 3. one cycle: write the eye, read what the PLC's rung made of it
    const cycle = await link.exchange([{ nodeId: id('Eye'), builtin: 1, value: true }], [id('Run'), id('Speed')])
    assert.deepEqual(cycle.writes, ['Good'])
    assert.deepEqual(cycle.reads, [
      { value: false, status: 'Good' },
      { value: 0.5, status: 'Good' },
    ])
    // a wrong type is a per-item status, not a failed cycle
    assert.deepEqual((await link.exchange([{ nodeId: id('Eye'), builtin: 4, value: 1 }], [])).writes, ['BadTypeMismatch'])

    // 4. the PLC goes away: the link says so without being asked
    await server.shutdown(0)
    const until = Date.now() + 5000
    while (closedWhy === null && Date.now() < until) await new Promise((r) => setTimeout(r, 50))
    assert.match(String(closedWhy), /lost|closed/)
    await link.close()

    // 5. nothing listening, and a server that only accepts secured clients
    const nobody = new OpcUaLink(join(pki, 'client'), () => {})
    assert.deepEqual(await nobody.connect('opc.tcp://127.0.0.1:48419'), { error: 'nothing answered at opc.tcp://127.0.0.1:48419' })
    const locked = await plc(48412, pki, true)
    try {
      const refused = new OpcUaLink(join(pki, 'client'), () => {})
      const { error: why } = await refused.connect('opc.tcp://127.0.0.1:48412')
      assert.match(why, /only accepts secured connections/)
      console.log(`  a server that only accepts secured clients: "${why}"`)
    } finally {
      await locked.shutdown(0)
    }

    // 6. a discovery server where a PLC was expected: told apart before any session, with what it lists
    const lds = await plc(48413, pki, false, true)
    try {
      const probe = new OpcUaLink(join(pki, 'client'), () => {})
      const r = await probe.connect('opc.tcp://127.0.0.1:48413')
      assert.equal(r.error, 'a discovery server, not a PLC')
      assert.deepEqual(r.discovery, []) // it lists only itself, which is not a PLC's server
      console.log(`  a discovery server: ${JSON.stringify(r)}`)
    } finally {
      await lds.shutdown(0)
    }
    // 7. a server with low OperationLimits: every request is split to fit them
    const small = await crowded(48414, pki, 150, ['A', 'B'], { operationLimits: { maxNodesPerRead: 100, maxNodesPerWrite: 100, maxNodesPerBrowse: 100 } })
    try {
      const link = new OpcUaLink(join(pki, 'client'), () => {})
      assert.deepEqual(await link.connect('opc.tcp://127.0.0.1:48414'), { error: '' })
      const { variables } = await link.browse()
      assert.equal(variables.length, 300)
      const ids = variables.filter((v) => v.path.at(-1) === 'A').map((v) => v.nodeId)
      const nodes = await link.describe(ids)
      assert.equal(nodes.length, 150)
      assert.ok(nodes.every((n) => n.dataType === 'ns=0;i=6'))
      const cycle = await link.exchange(ids.map((nodeId, i) => ({ nodeId, builtin: 6, value: i })), ids)
      assert.equal(cycle.writes.length, 150)
      assert.ok(cycle.writes.every((s) => s === 'Good'))
      assert.deepEqual(cycle.reads.map((r) => r.value), ids.map((_, i) => i))
      await link.close()
    } finally {
      await small.shutdown(0)
    }

    // 8. a server with two browse continuation points: the nodes it has none left for are browsed again, not lost
    const paged = await crowded(48415, pki, 10, ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'], { maxBrowseContinuationPoints: 2 })
    try {
      const link = new OpcUaLink(join(pki, 'client'), () => {})
      assert.deepEqual(await link.connect('opc.tcp://127.0.0.1:48415'), { error: '' })
      // a PLC pages a node's references at its own size; node-opcua's server pages only at the size the client asks
      link.session.requestedMaxReferencesPerNode = 5
      const { variables, truncated } = await link.browse()
      assert.equal(truncated, false)
      assert.equal(variables.length, 80)
      await link.close()
    } finally {
      await paged.shutdown(0)
    }

    // 9. a PLC's own types: each described by the built-in it comes down to, and written as that
    const typed = await ownTypes(48416, pki)
    try {
      const link = new OpcUaLink(join(pki, 'client'), () => {})
      assert.deepEqual(await link.connect('opc.tcp://127.0.0.1:48416'), { error: '' })
      const { variables } = await link.browse()
      const names = ['Mode', 'Speed', 'Delay', 'Level', 'Count']
      const ids = names.map((name) => variables.find((v) => v.path.at(-1) === name).nodeId)
      const nodes = await link.describe(ids)
      // an enumeration as Int32, an alias of Int16 as Int16, Duration as Double, an abstract Number by its value's
      // Float, and Int64 as itself (the app refuses it)
      assert.deepEqual(nodes.map((n) => n.builtin), [6, 4, 11, 10, 8])
      assert.ok(nodes[0].dataType.startsWith('ns=1;'))
      const writes = [2, 7, 500, 0.25].map((value, i) => ({ nodeId: ids[i], builtin: nodes[i].builtin, value }))
      const cycle = await link.exchange(writes, ids.slice(0, 4))
      assert.deepEqual(cycle.writes, ['Good', 'Good', 'Good', 'Good'])
      assert.deepEqual(cycle.reads.map((r) => r.value), [2, 7, 500, 0.25])
      // a text: a String node is described as one, read as its text (null when the PLC set none) and written as text
      const text = ['Label', 'Blank'].map((name) => variables.find((v) => v.path.at(-1) === name).nodeId)
      assert.deepEqual((await link.describe(text)).map((n) => n.builtin), [12, 12])
      assert.deepEqual((await link.exchange([], text)).reads, [{ value: 'A-100', status: 'Good' }, { value: null, status: 'Good' }])
      const wrote = await link.exchange([{ nodeId: text[0], builtin: 12, value: '0012345' }, { nodeId: text[1], builtin: 12, value: '' }], text)
      assert.deepEqual(wrote.writes, ['Good', 'Good'])
      assert.deepEqual(wrote.reads.map((r) => r.value), ['0012345', ''])
      await link.close()
    } finally {
      await typed.shutdown(0)
    }
    // 10. a browse request carries the browse timeout and a bounded reference count; a cycle keeps the short one
    const timed = await crowded(48417, pki, 30, ['A'])
    try {
      const link = new OpcUaLink(join(pki, 'client'), () => {})
      assert.deepEqual(await link.connect('opc.tcp://127.0.0.1:48417'), { error: '' })
      const sent = []
      const watch = (session) => {
        const real = session.performMessageTransaction.bind(session)
        session.performMessageTransaction = (request, cb) => {
          sent.push({ kind: request.constructor.name, timeout: request.requestHeader.timeoutHint, max: request.requestedMaxReferencesPerNode })
          return real(request, cb)
        }
      }
      watch(link.session)
      const { variables } = await link.browse()
      assert.equal(variables.length, 30)
      const browses = sent.filter((s) => s.kind === 'BrowseRequest')
      assert.ok(browses.length > 0)
      assert.ok(browses.every((s) => s.timeout === 30000 && s.max === 1000))
      sent.length = 0
      await link.exchange([], [variables[0].nodeId])
      // no hint of its own: the client's 5 s default applies
      assert.ok(sent.every((s) => !s.timeout))

      // 11. a batch that times out goes again in halves, each time on a new session; later batches keep the size
      const sizes = []
      const sessions = new Set()
      let failOver = 8
      const realBatch = link.browseBatch.bind(link)
      link.browseBatch = async (batch) => {
        sizes.push(batch.length)
        sessions.add(link.session)
        if (batch.length > failOver) throw new Error('Transaction has timed out ( timeout = 30000 ms , request = BrowseRequest)')
        return realBatch(batch)
      }
      let again = await link.browse()
      assert.equal(again.variables.length, 30)
      assert.deepEqual(again.skipped, [])
      // the root, then 30 objects: 30 fails, 15 fails, 8 passes and the rest go 8 at a time; their 30 variables too
      assert.deepEqual(sizes, [1, 30, 15, 8, 8, 8, 6, 8, 8, 8, 6])
      assert.equal(sessions.size, 3) // the first session, and one after each timeout

      // 12. a node that times out alone twice is left out, by its path, and the rest are still found
      sizes.length = 0
      failOver = Infinity
      link.browseBatch = async (batch) => {
        sizes.push(batch.length)
        if (batch.some((n) => n.path.join('.') === 'M7')) throw new Error('BadTimeout')
        return realBatch(batch)
      }
      again = await link.browse()
      assert.deepEqual(again.skipped, ['M7'])
      assert.equal(again.variables.length, 29) // M7.A sits under the skipped node
      assert.ok(!again.variables.some((v) => v.path[0] === 'M7'))
      // a link whose session was swapped still works
      assert.deepEqual((await link.exchange([], [variables[0].nodeId])).reads[0].status, 'Good')
      await link.close()
    } finally {
      await timed.shutdown(0)
    }
    // 13. a browse says how many variables it has found as it goes, ending at the whole count
    const counted = await crowded(48420, pki, 40, ['A', 'B'], { operationLimits: { maxNodesPerBrowse: 10 } })
    try {
      const link = new OpcUaLink(join(pki, 'client'), () => {}, { progressMs: 0 })
      assert.deepEqual(await link.connect('opc.tcp://127.0.0.1:48420'), { error: '' })
      const heard = []
      const { variables } = await link.browse([], (found) => heard.push(found))
      assert.equal(variables.length, 80)
      assert.ok(heard.length > 2, `heard ${heard.length} reports`)
      assert.ok(heard.every((n, i) => i === 0 || n >= heard[i - 1]))
      assert.equal(heard.at(-1), 80)
      await link.close()
    } finally {
      await counted.shutdown(0)
    }

    // 14. start points: a path keeps each variable's whole path, a NodeId starts at its own name, overlaps list once
    const tree = await layered(48418, pki)
    try {
      const link = new OpcUaLink(join(pki, 'client'), () => {})
      assert.deepEqual(await link.connect('opc.tcp://127.0.0.1:48418'), { error: '' })
      const paths = (r) => r.variables.map((v) => v.path.join('.')).sort()
      assert.deepEqual(paths(await link.browse()), ['DeviceSet.Cnc.Axis1.Enabled', 'DeviceSet.PLC.Programs.Main.Eye', 'DeviceSet.PLC.Programs.Main.Run'])
      // matched ignoring case, and spelled as the server spells it
      assert.deepEqual(paths(await link.browse([{ path: ['deviceset', 'PLC', 'programs'] }])), ['DeviceSet.PLC.Programs.Main.Eye', 'DeviceSet.PLC.Programs.Main.Run'])
      assert.deepEqual(paths(await link.browse([{ nodeId: tree.programs }])), ['Programs.Main.Eye', 'Programs.Main.Run'])
      assert.deepEqual(paths(await link.browse([{ path: ['DeviceSet', 'PLC'] }, { path: ['DeviceSet'] }, { path: ['DeviceSet'] }])), paths(await link.browse()))
      // the exact spelling wins over a match ignoring case; two matches ignoring case, neither exact, are refused
      assert.deepEqual((await link.browse([{ path: ['Twins', 'Cell'] }])).variables, [])
      await assert.rejects(link.browse([{ path: ['Twins', 'cell'] }]), /Twins\.cell names 2 nodes on the PLC: browse from its NodeId instead/)
      await assert.rejects(link.browse([{ path: ['DeviceSet', 'Nope'] }]), /the PLC has no DeviceSet\.Nope to browse from/)
      await assert.rejects(link.browse([{ nodeId: 'ns=1;s=Nope' }]), /the PLC has no node ns=1;s=Nope to browse from/)
      await link.close()
    } finally {
      await tree.server.shutdown(0)
    }
    // 15. arrays on a server that is not this app's: an element by index range, and a node per element in the browse
    const arrayed = await withArrays(48420, pki)
    try {
      const link = new OpcUaLink(join(pki, 'client'), () => {})
      assert.deepEqual(await link.connect('opc.tcp://127.0.0.1:48420'), { error: '' })
      const { variables } = await link.browse()
      const paths = variables.map((v) => v.path.join('.')).sort()
      assert.deepEqual(paths, ['Main.Counts', 'Main.Grid', 'Main.Lanes', 'Main.Level', 'Main.Stops', 'Main.Stops.Stops[0]', 'Main.Stops.Stops[1]'])
      const id = (path) => variables.find((v) => v.path.join('.') === path).nodeId
      const nodes = await link.describe([id('Main.Lanes'), id('Main.Counts'), id('Main.Grid'), id('Main.Level'), id('Main.Stops.Stops[1]')])
      assert.deepEqual(nodes.map((n) => [n.builtin, n.rank, n.dims]), [
        [1, 1, [4]],
        [4, 1, [5]],
        [4, 2, [2, 3]],
        [10, 1, [2]], // an abstract type, by its elements' own
        [1, -1, []],
      ])
      let r = await link.exchange(
        [
          { nodeId: id('Main.Lanes'), builtin: 1, value: true, indexRange: '3' },
          { nodeId: id('Main.Counts'), builtin: 4, value: 99, indexRange: '0' },
          { nodeId: id('Main.Level'), builtin: 10, value: 2.5, indexRange: '1' },
        ],
        [{ nodeId: id('Main.Lanes'), indexRange: '1' }, { nodeId: id('Main.Lanes'), indexRange: '3' }, { nodeId: id('Main.Counts'), indexRange: '0' }, { nodeId: id('Main.Counts'), indexRange: '4' }, { nodeId: id('Main.Grid'), indexRange: '1,2' }, { nodeId: id('Main.Level'), indexRange: '1' }, id('Main.Stops.Stops[1]')],
      )
      assert.deepEqual(r.writes, ['Good', 'Good', 'Good'])
      assert.deepEqual(r.reads.map((x) => x.value), [true, true, 99, 14, 12, 2.5, true])
      // only the element written changed
      const whole = await link.session.read([id('Main.Lanes'), id('Main.Counts')].map((nodeId) => ({ nodeId, attributeId: 13 })))
      assert.deepEqual(Array.from(whole[0].value.value), [false, true, false, true])
      assert.deepEqual(Array.from(whole[1].value.value), [99, 11, 12, 13, 14])
      // past the end is a per-item status, and an index that is not one fails the call in words
      r = await link.exchange([{ nodeId: id('Main.Lanes'), builtin: 1, value: true, indexRange: '9' }], [{ nodeId: id('Main.Lanes'), indexRange: '9' }])
      assert.match(r.writes[0], /^BadIndexRange/)
      assert.match(r.reads[0].status, /^BadIndexRange/)
      await assert.rejects(link.exchange([], [{ nodeId: id('Main.Lanes'), indexRange: '1:2' }]), /is not the index of an array element/)
      await link.close()
    } finally {
      await arrayed.shutdown(0)
    }
    console.log('opcUaIo: all checks passed')
  } finally {
    await server.shutdown(0).catch(() => {})
    rmSync(pki, { recursive: true, force: true })
  }
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e)
    process.exit(1)
  },
)
