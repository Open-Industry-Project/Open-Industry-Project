// Production and dev both load baked part assets. Give a second copy of each rig its actual
// source bytes under their own hash, then check both draws against the authored GLB in one boot.
// Run npm run build && node e2e/verify-prod-draco-rigs.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { chromium } from 'playwright'
import { startServer } from './_server.mjs'
import { appReady } from './_settle.mjs'
import { rendered } from './_viewport.mjs'

const read = path => readFileSync(new URL('../' + path, import.meta.url))
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const assetPath = bytes => '/part-assets/' + hash(bytes) + '.glb'
const rigs = ['agv', 'six-axis-robot', 'gantry'].map(dir => {
  const { id, assets, geometry } = JSON.parse(read('examples/parts/' + dir + '/rig.json'))
  const source = assets.find(a => a.id === 'glb')
  const bytes = read('public' + source.url)
  const links = geometry.links.filter(l => l.shape.kind === 'mesh').map(l => ({ link: l.name, node: l.shape.node }))
  assert.ok(links.length, id + ' has no mesh links')
  return { id, bytes, links, names: geometry.links.map(l => l.name), rawUrl: assetPath(bytes) }
})

// These rigs name mesh nodes directly. The renderer packs missing attributes with defaults,
// so validate the sampled channels in the response before comparing the mounted geometry.
function primitives(bytes, compressed) {
  const glb = JSON.parse(bytes.toString('utf8', 20, 20 + bytes.readUInt32LE(12)))
  const meshes = new Map()
  for (const n of glb.nodes) {
    if (n.mesh == null) continue
    assert.ok(n.name && !meshes.has(n.name), 'Expected a unique rig node name')
    meshes.set(n.name, glb.meshes[n.mesh].primitives.map(p => {
      const draco = p.extensions?.KHR_draco_mesh_compression
      assert.equal(!!draco, compressed, n.name + ' Draco compression')
      for (const key of ['POSITION', 'NORMAL', 'TEXCOORD_0']) {
        assert.ok(key in p.attributes, n.name + ' missing ' + key)
        if (draco) assert.ok(key in draco.attributes, n.name + ' missing compressed ' + key)
      }
      const pos = glb.accessors[p.attributes.POSITION]
      return { tris: glb.accessors[p.indices].count / 3, bounds: [...pos.min, ...pos.max] }
    }))
  }
  return meshes
}

function close(actual, expected, label) {
  assert.equal(actual.length, expected.length, label)
  // Draco quantizes vertex positions. Allow up to 2 mm on part-sized meshes.
  const delta = Math.max(...actual.map((v, i) => Math.abs(v - expected[i])))
  assert.ok(delta <= 0.002, label + ' differs by ' + delta)
}

function verifyRig(rig, pair, baked) {
  const source = primitives(rig.bytes, false)
  const shipped = primitives(baked, true)
  assert.deepEqual([...shipped.keys()].sort(), [...source.keys()].sort(), rig.id + ' node names')
  assert.deepEqual([...new Set(rig.links.map(l => l.node))].sort(), [...source.keys()].sort(), rig.id + ' mounted nodes')
  let count = 0
  for (const { link, node } of rig.links) {
    const label = rig.id + '/' + link
    const expected = source.get(node)
    assert.ok(expected.length, label + ' has no primitives')
    const raw = pair.raw.meshes.filter(m => m.link === link)
    const prod = pair.prod.meshes.filter(m => m.link === link)
    assert.equal(raw.length, expected.length, label + ' source primitives')
    assert.equal(prod.length, expected.length, label + ' shipped primitives')
    for (const [i, { tris, bounds }] of expected.entries()) {
      for (const m of [raw[i], prod[i]]) {
        assert.equal(m.node, node, label + ' mounted node')
        assert.equal(m.tris, tris, label + ' triangles')
        close(m.bounds, bounds, label + ' local bounds')
      }
      close(prod[i].model, raw[i].model, label + ' world transform')
      count++
    }
  }
  assert.equal(pair.raw.meshes.length, count, rig.id + ' unexpected source draws')
  assert.equal(pair.prod.meshes.length, count, rig.id + ' unexpected shipped draws')
  const names = [...rig.names].sort()
  assert.deepEqual(Object.keys(pair.raw.links).sort(), names, rig.id + ' source links')
  assert.deepEqual(Object.keys(pair.prod.links).sort(), names, rig.id + ' shipped links')
  for (const link of names) close(pair.prod.links[link], pair.raw.links[link], rig.id + '/' + link + ' position')
  console.log('PASS ', rig.id, count, 'mounted primitives,', rig.names.length, 'link poses')
}

async function probe(page) {
  const errors = []
  const responses = new Map()
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()) })
  page.on('response', res => {
    const path = new URL(res.url()).pathname
    if (path.startsWith('/part-assets/') && path.endsWith('.glb')) responses.set(path, res)
  })
  for (const { rawUrl, bytes } of rigs) {
    await page.route(url => url.pathname === rawUrl, route => route.fulfill({ contentType: 'model/gltf-binary', body: bytes }))
  }

  await page.addInitScript(() => localStorage.setItem('oip-web/tutorial-done', '1'))
  await page.goto('/app/?hook', { waitUntil: 'domcontentloaded' })
  await appReady(page)
  const subjects = rigs.map(({ id, rawUrl, bytes }) => ({ id, rawUrl, sha256: hash(bytes) }))
  await page.waitForFunction(list => list.every(r => window.__oip.getPackage(r.id)), subjects, { timeout: 120000 })
  await page.evaluate(list => {
    const { store, getPackage, sim, view } = window.__oip
    if (!view.session) throw Error('Expected the Rust viewport')
    const parts = [], packages = []
    for (const [i, { id, rawUrl, sha256 }] of list.entries()) {
      const pkg = getPackage(id)
      const raw = { ...pkg, id: id + '.raw', assets: pkg.assets.map(a => a.id === 'glb'
        ? { id: a.id, mime: a.mime, url: rawUrl, sha256 } : a) }
      packages.push(raw)
      for (const [part, z] of [[pkg, 0], [raw, 8]]) {
        parts.push({ type: 'part', id: part.id, packageId: part.id, name: part.name,
          position: [i * 8, 0, z], rotationY: 0, params: {} })
      }
    }
    store.loadScene({ version: store.getState().scene.version, parts, packages }, { persist: false })
    sim.prewarm()
  }, subjects)
  await page.waitForFunction(list => {
    const machines = window.__oip.view.session.factory.machines
    return list.every(({ id }) => machines.has(id) && machines.has(id + '.raw'))
  }, subjects, { timeout: 120000 })
  await rendered(page, 180000)
  await page.waitForFunction(() => window.__oip.sim.physicsInfo, null, { timeout: 90000 })
  const { pairs, variant } = await page.evaluate(list => {
    const { view, sim } = window.__oip
    const { table, factory } = view.session
    const visible = new Set(table.visible())
    function inspect(id) {
      const machine = factory.machines.get(id)
      const url = machine.pkg.assets.find(a => a.id === 'glb').url
      const z = machine.part.position[2]
      const links = {}
      for (const { name } of machine.template.rig.links) {
        const [x, y, wz] = view.rigLinkGizmo(id, name).worldPos
        links[name] = [x, y, wz - z]
      }
      const meshes = []
      for (const { slot } of machine.slots) {
        const { node, link } = slot.owner
        if (node === undefined) continue
        if (!visible.has(slot) || slot.owner.partId !== id) throw Error(id + '/' + link + ' missing draw')
        const { min, max, indices } = slot.batch.mesh
        const model = [...slot.model]
        model[14] -= z
        meshes.push({ node, link, model, tris: indices.length / 3, bounds: [...min, ...max] })
      }
      return { url, meshes, links }
    }
    return { pairs: list.map(({ id }) => ({ raw: inspect(id + '.raw'), prod: inspect(id) })), variant: sim.physicsInfo.variant }
  }, subjects)
  assert.equal(variant, 'rust-wasm', 'Production simulation worker')
  console.log('PASS  Rust physics worker ready')
  for (const [i, rig] of rigs.entries()) {
    const pair = pairs[i]
    assert.equal(pair.raw.url, rig.rawUrl)
    assert.notEqual(pair.prod.url, rig.rawUrl, rig.id + ' shares its source file')
    const responseBytes = async url => {
      const res = responses.get(url)
      assert.ok(res?.ok(), rig.id + ' missing model response ' + url)
      const bytes = await res.body()
      assert.equal(assetPath(bytes), url, rig.id + ' model hash')
      return bytes
    }
    await responseBytes(pair.raw.url)
    verifyRig(rig, pair, await responseBytes(pair.prod.url))
  }
  assert.deepEqual(errors, [], 'Production page errors')
}

async function main() {
  const { port, vite } = await startServer({ production: true })
  let browser
  try {
    browser = await chromium.launch({ headless: true })
    const page = await browser.newPage({ baseURL: 'http://127.0.0.1:' + port, serviceWorkers: 'block' })
    await probe(page)
  } finally {
    await browser?.close()
    vite.kill()
  }
}

main().catch(error => {
  console.error('FAIL  Production Draco rigs', error)
  process.exitCode = 1
})
