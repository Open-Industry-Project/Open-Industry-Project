// Read the live scene after the last fetched model and texture reach the GPU.
/* global window, requestAnimationFrame */
export async function rendered(page, timeout = 90000) {
  await page.waitForFunction(() => {
    const app = window.__oip
    return app?.view?.getStats().frames > 0 && !app.assetsBusy() && !app.view.heldParts()
  }, null, { timeout })
  await frames(page, 2)
}

export const frames = (page, count) => page.evaluate(async n => {
  while (n-- > 0) await new Promise(requestAnimationFrame)
}, count)

// A static view can keep its last canvas image. Move by two centimetres
// per frame so draw-count comparisons exercise real submissions.
export async function cameraFrames({ count = 0, duration = 0 }) {
  const { view } = window.__oip
  const pose = view.cameraPose()
  const start = performance.now()
  const initial = view.getStats().submittedFrames
  const times = []
  let i = 0, previous = start
  try {
    while (i < count || previous - start < duration) {
      view.setCameraPose({ ...pose, px: pose.px + (i++ % 2 ? 0 : .02) }, { instant: true })
      await new Promise(requestAnimationFrame)
      const now = performance.now()
      if (now - start > 300) times.push(now - previous)
      previous = now
    }
  } finally {
    view.setCameraPose(pose, { instant: true })
  }
  await new Promise(requestAnimationFrame)
  if (view.getStats().submittedFrames - initial < i) throw Error('A camera change did not draw')
  return times
}

// Check row identity after growth and compaction, including hidden rows.
// A stale index would move or repaint a different part on the next frame.
export function auditRows() {
  const { table, warehouse, factory } = window.__oip.view.session
  let next = 0, active = 0
  const mounted = new Set()
  for (const batch of table.batches) {
    if (batch.first !== next || batch.slots.length > batch.capacity) throw Error('Invalid instance range at ' + next)
    const free = new Set(batch.free)
    if (free.size !== batch.free.length) throw Error('Repeated free slot')
    for (let i = 0; i < batch.slots.length; i++) {
      const slot = batch.slots[i]
      if (table.instance(next + i) !== slot || free.has(i) !== !slot) throw Error('Row mismatch at ' + (next + i))
      if (!slot) continue
      if (slot.index !== i || slot.batch !== batch || mounted.has(slot)) throw Error('Stale geometry at ' + (next + i))
      mounted.add(slot)
      active++
    }
    next += batch.capacity
  }
  if (next !== table.stats.reserved || active !== table.stats.instances) throw Error('Inconsistent instance counts')
  const drawn = new Set(table.visible())
  for (const [name, section] of warehouse.rows) {
    for (const { item } of section) {
      if (!mounted.has(item) || drawn.has(item) !== (item.visible && !item.owner.volume)) throw Error('Stale building section ' + name)
    }
  }
  for (const [id, machine] of factory.machines) {
    for (const { slot } of machine.slots) {
      if (!mounted.has(slot) || slot.owner.partId !== id || (!machine.visible && slot.visible)) throw Error('Stale machine ' + id)
    }
  }
  for (const [id, body] of factory.cargo.bodies) {
    for (const slot of body.slots) {
      const { item } = slot
      if (!mounted.has(item) || !drawn.has(item)) throw Error('Stale cargo row ' + id)
      // A sleeve follows its anchor but has no independent picking target.
      if (slot.dressing) {
        if (!slot.bound || slot.body !== body || !item.owner.ignorePick || item.owner.frameId !== undefined)
          throw Error('Stale cargo dressing ' + id)
      } else if (item.owner.frameId !== id) throw Error('Stale cargo owner ' + id)
    }
  }
  return { active, visible: drawn.size, reserved: next, running: !!factory.frame }
}

export function wallCounts() {
  const { warehouse, atlas } = window.__oip.view.session
  let bakedWalls = 0, wallCasters = 0
  for (const side of ['nz', 'nx', 'px', 'pz']) {
    for (const { item } of warehouse.rows.get(side)) {
      const { lightMap, page, flags } = item.surface
      const base = page << 8
      const bytes = lightMap && !(flags & 256) && atlas.resident.get(base + lightMap)
      if (bytes && bytes !== atlas.resident.get(base)) bakedWalls++
      if (item.surface.flags & 8) wallCasters++ // CAST
    }
  }
  return { bakedWalls, wallCasters }
}

// Fraction of pixels where at least one RGB channel moved by more than 12.
export async function changedPixels(a, b) {
  const { default: sharp } = await import('sharp')
  const [before, after] = await Promise.all([a, b].map(path =>
    sharp(path).removeAlpha().raw().toBuffer({ resolveWithObject: true })))
  const { width, height } = before.info
  if (after.info.width !== width || after.info.height !== height) throw Error('Screenshot dimensions changed')
  const x = before.data, y = after.data
  let changed = 0
  for (let i = 0; i < x.length; i += 3) {
    if (Math.abs(x[i] - y[i]) > 12 || Math.abs(x[i + 1] - y[i + 1]) > 12 || Math.abs(x[i + 2] - y[i + 2]) > 12) changed++
  }
  return changed / (width * height)
}

/** Browser init script. Count calls on the real device, including failed compiles. */
export function countPipelines() {
  const counts = window.viewportCommands = { pipelines: [], programs: 0, colour: 0, depth: 0, bundles: 0, colourByPass: {} }
  function observe(proto, method, onCall) {
    const impl = proto?.[method]
    if (!impl) return
    Object.defineProperty(proto, method, { value(...args) {
      onCall(args[0])
      return impl.apply(this, args)
    } })
  }
  for (const method of ['createRenderPipeline', 'createRenderPipelineAsync']) {
    observe(window.GPUDevice?.prototype, method, d => counts.pipelines.push(d.vertex.entryPoint ?? d.label))
  }
  observe(window.GPUDevice?.prototype, 'createRenderBundleEncoder', () => counts.bundles++)
  observe(window.GPUCommandEncoder?.prototype, 'beginRenderPass', d => {
    if (d.colorAttachments.length) {
      counts.colour++
      const key = d.label ?? 'unlabelled'
      counts.colourByPass[key] = (counts.colourByPass[key] ?? 0) + 1
    }
    else counts.depth++
  })
  observe(window.WebGL2RenderingContext?.prototype, 'linkProgram', () => counts.programs++)
}

// Rebuild stopped casts in an isolated table so the audit cannot fix stale live rows.
export function auditBeams() {
  const { table, factory } = window.__oip.view.session
  const scratch = new table.constructor(1, false)
  const errors = []
  for (const m of factory.machines.values()) {
    if (!m.beams?.rays.length) continue
    const fresh = new m.beams.constructor(scratch, m.template.rig, m.template.params, name => m.world(name))
    fresh.show(m.visible)
    if (factory.frame) fresh.probe(factory.frame, m.part.id)
    else fresh.probe(factory.cargo.previous)
    const summary = b => b.rays.map(({ name, slot, length }) =>
      [name, length, slot.visible, slot.color, slot.visible ? slot.model : null])
    if (JSON.stringify(summary(fresh)) !== JSON.stringify(summary(m.beams))) errors.push('Stale beams on ' + m.part.id)
    fresh.dispose()
  }
  return errors
}

// One instance per draw provides an independent pixel and pick reference.
// Leave vertices shared. The same Rust pipeline, upload and culling still run.
export function separateDraws(scope = 'all') {
  const { table } = window.__oip.view.session
  const batches = []
  for (const b of table.batches) {
    const items = b.slots.filter(Boolean)
    if (items.length < 2 ||
        (scope === 'building' && !items.some(item => item.owner.building)) ||
        (scope === 'machines' && !items.some(item => item.owner.partId))) {
      batches.push(b)
      continue
    }
    for (const item of items) {
      item.batch = { ...b, slots: [item], free: [], capacity: 1, surface: item.surface }
      item.index = 0
      batches.push(item.batch)
    }
  }
  table.batches = batches
  table.releaseUnused()
  window.__oip.view.session.changed = true
}

// Resolve the pairs sent to the GPU while the active table still owns the indices.
export function observeSelection() {
  const { viewer, table } = window.__oip.view.session
  const original = viewer.highlight.bind(viewer)
  viewer.highlight = pairs => {
    original(pairs)
    const set = new Map()
    for (let i = 0; i < pairs.length; i += 2) {
      const slot = table.instance(pairs[i])
      if (!slot || slot.owner.volume) throw Error('Outline submitted for an empty or query row')
      set.set(slot, pairs[i + 1])
    }
    window.outlined = set
  }
}

// Record bundle commands so pixel checks can also replay them directly on the pass.
export function observeBundles(direct) {
  const commands = new WeakMap()
  const state = window.backdropDraws = { active: false, directCalls: 0, bundledCalls: 0 }
  const wrap = (owner, method, invoke) => {
    const original = owner[method]
    Object.defineProperty(owner, method, { value(...args) {
      return invoke(this, args, () => original.apply(this, args))
    } })
  }
  const encoder = window.GPURenderBundleEncoder.prototype
  for (const method of ['setPipeline', 'setBindGroup', 'setIndexBuffer', 'setVertexBuffer', 'drawIndexedIndirect']) {
    wrap(encoder, method, (self, args, run) => {
      if (!commands.has(self)) commands.set(self, [])
      // Dynamic offsets can refer to wasm memory which can grow before replay.
      if (method === 'setBindGroup' && args[2]) args[2] = args[2].slice()
      commands.get(self).push([method, args])
      return run()
    })
  }
  wrap(encoder, 'finish', (self, args, run) => {
    const bundle = run()
    commands.set(bundle, commands.get(self) ?? [])
    return bundle
  })
  const passage = window.GPURenderPassEncoder.prototype
  const count = (key, offset) => {
    if (key === 'direct') state.directCalls++
    else state.bundledCalls++
    if (!state.active) return
    const group = window.__oip.view.session.table.batches[offset / 20]
    if (group?.slots.some(s => s?.visible && s.owner.building && !s.owner.partId)) state[key]++
  }
  wrap(passage, 'drawIndexedIndirect', (self, args, run) => {
    count('direct', args[1])
    return run()
  })
  wrap(passage, 'executeBundles', (self, [bundles], run) => {
    for (const bundle of bundles) for (const [method, values] of commands.get(bundle)) {
      if (direct) self[method](...values)
      else if (method === 'drawIndexedIndirect') count('bundled', values[1])
    }
    if (!direct) return run()
  })
}

export function screenPoint(page, position) {
  return page.evaluate(pos => {
    const { view } = window.__oip
    const { x, y, visible } = view.worldToScreen(...pos)
    const r = view.session.canvas.getBoundingClientRect()
    const inside = visible && Math.abs((x - r.left) / r.width - 0.5) < 0.475 &&
      Math.abs((y - r.top) / r.height - 0.5) < 0.475
    return { x, y, inside }
  }, position)
}

// Bounds of the drawn vertices. A rotated mesh can leave the corners of
// its local bounding box empty, so the transformed box alone is not enough.
export function drawnBounds({ id, match = '', relative = false }) {
  const { factory } = window.__oip.view.session
  const machine = factory.machines.get(id)
  if (!machine) throw Error('Missing machine ' + id)
  const offset = relative ? machine.part.position : [0, 0, 0]
  const lo = [Infinity, Infinity, Infinity]
  const hi = [-Infinity, -Infinity, -Infinity]
  const filter = new RegExp(match)
  let count = 0
  for (const { slot, piece } of machine.slots) {
    if (!slot.visible || slot.owner.volume || ![piece.name, piece.link].some(s => filter.test(s ?? ''))) continue
    const { vertices } = slot.batch.mesh
    const m = slot.model
    for (let i = 0; i < vertices.length; i += 11) {
      for (let k = 0; k < 3; k++) {
        const v = m[k] * vertices[i] + m[k+4] * vertices[i+1] + m[k+8] * vertices[i+2] + m[k+12] - offset[k]
        lo[k] = Math.min(lo[k], v)
        hi[k] = Math.max(hi[k], v)
      }
    }
    count++
  }
  if (!count || ![...lo, ...hi].every(Number.isFinite)) throw Error('Missing geometry ' + match + ' on ' + id)
  return { lo, hi, count }
}

export async function orbit(page, tx, ty, tz, distance, azimuth, elevation) {
  const a = azimuth * Math.PI / 180, e = elevation * Math.PI / 180
  await page.evaluate(pose => window.__oip.view.setCameraPose(pose, { instant: true }), {
    tx, ty, tz, px: tx + distance * Math.cos(e) * Math.sin(a),
    py: ty + distance * Math.sin(e), pz: tz + distance * Math.cos(e) * Math.cos(a),
  })
  await rendered(page)
}

export async function vertexNear(page, partId, target, eps = 0.005, maxY = Infinity, links = null) {
  await rendered(page)
  return page.evaluate(({ partId, target, eps, maxY, links }) => {
    const machine = window.__oip.view.session.factory.machines.get(partId)
    if (!machine?.slots.length) throw Error('Missing part ' + partId)
    let examined = 0
    for (const { slot, piece } of machine.slots) {
      if (!slot.visible || slot.owner.volume || (links && !links.includes(piece.link))) continue
      examined++
      const m = slot.model, v = slot.batch.mesh.vertices
      for (let i = 0; i < v.length; i += 11) {
        const x = v[i], y = v[i + 1], z = v[i + 2]
        const wx = m[0] * x + m[4] * y + m[8] * z + m[12]
        const wy = m[1] * x + m[5] * y + m[9] * z + m[13]
        const wz = m[2] * x + m[6] * y + m[10] * z + m[14]
        if (wy <= maxY && Math.hypot(wx - target.x, wz - target.z) < eps) return true
      }
    }
    if (!examined) throw Error("Missing drawn geometry on " + partId)
    return false
  }, { partId, target, eps, maxY, links })
}
