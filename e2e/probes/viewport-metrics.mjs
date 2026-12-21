// Runs before SES. GPU commands inside a replayed render bundle count on each execute.
// This measures allocation requests, not driver-private memory or compositor buffers.
export function instrument() {
  localStorage.setItem('oip-web/tutorial-done','1')
  if (typeof GPUDevice === 'undefined') return
  const resources = []
  const commands = new WeakMap()
  let draws = 0
  let writes = 0
  let bytes = 0
  const wrap = (target, key, use) => {
    const method = target[key]
    if (method) target[key] = function(...args) {
      const result = Reflect.apply(method,this,args)
      use(this,args,result)
      return result
    }
  }
  const alive = new WeakMap()
  const track = (item, size, type) => {
    if (!item) return
    const entry = { handle:new WeakRef(item),size,type }
    alive.set(item,entry)
    resources.push(entry)
  }
  const drop = item => {
    const entry = alive.get(item)
    if (entry) entry.size = 0
  }
  wrap(GPUDevice.prototype,'createBuffer',(_,__,b) => track(b,b.size,'buffers'))
  wrap(GPUDevice.prototype,'createTexture',(_,__,t) => {
    const fmt = t.format
    const channels = fmt.startsWith('rgba') || fmt.startsWith('bgra') ? 4 : fmt.startsWith('rg') ? 2 : 1
    const texel = /^(?:r|rg|rgba|bgra)(8|16|32)(?:float|uint|sint|snorm|unorm)/.exec(fmt)
    const bpp = texel ? channels * Number(texel[1])/8 : fmt === 'depth16unorm' ? 2 : 4
    let amount = 0
    for (let mip=0;mip<t.mipLevelCount;mip++) {
      const layers = t.dimension === '3d' ? Math.max(1,t.depthOrArrayLayers>>mip) : t.depthOrArrayLayers
      amount += Math.max(1,t.width>>mip)*Math.max(1,t.height>>mip)*layers*t.sampleCount*bpp
    }
    track(t,amount,'textures')
  })
  wrap(GPUBuffer.prototype,'destroy',drop)
  wrap(GPUTexture.prototype,'destroy',drop)
  const bundle = GPURenderBundleEncoder.prototype, pass = GPURenderPassEncoder.prototype
  for (const key of ['draw','drawIndexed','drawIndirect','drawIndexedIndirect']) {
    wrap(bundle,key,b => commands.set(b,(commands.get(b) ?? 0)+1))
    wrap(pass,key,() => draws++)
  }
  wrap(bundle,'finish',(b,_,result) => commands.set(result,commands.get(b) ?? 0))
  wrap(pass,'executeBundles',(_,args) => {
    for (const b of args[0]) draws += commands.get(b) ?? 0
  })
  wrap(GPUQueue.prototype,'writeBuffer',(_,args) => {
    const src = args[2], unit = src.BYTES_PER_ELEMENT ?? 1
    bytes += args[4] === undefined ? src.byteLength - (args[3] ?? 0)*unit : args[4]*unit
    writes++
  })
  window.viewportMetrics = {
    workload: () => ({ draws,writes,bytes }),
    memory: () => {
      const result = { buffers:0,textures:0 }
      for (const entry of resources) if (entry.handle.deref()) result[entry.type] += entry.size
      return result
    },
  }
}

export async function sample({frames,orbit,pose,sweep,trackCarton,trackMotion = trackCarton}) {
  const {view,controller} = window.__oip
  const measure = () => {
    const stats = view.getStats()
    return { ...stats, time:performance.now(), sim:controller.lastFrame?.simTime ?? 0, ...window.viewportMetrics?.workload() }
  }
  const frame = () => new Promise(requestAnimationFrame)
  const times = []
  const cpu = []
  const x = pose.px - pose.tx, z = pose.pz - pose.tz
  await frame()
  const first = measure()
  const before = { ...window.floorPasses }
  const startX = trackCarton && controller.lastFrame.positions[0]
  // A display tick can arrive between two worker frames. Count only
  // intervals with a new simulation time when checking for missed draws.
  const motion = trackMotion && Number.isFinite(first.submittedFrames)
    ? { motionUpdates: 0, missedMotion: 0 } : null
  const poseIntervals = []
  let lastPose = first.time
  let last = first
  for (let i=0;i<frames;i++) {
    if (orbit) {
      const phase = 2*Math.PI*(i+1)/frames
      const a = sweep ? sweep*Math.sin(phase) : phase
      const c = Math.cos(a), s = Math.sin(a)
      view.setCameraPose({...pose, px:pose.tx+x*c+z*s, pz:pose.tz+z*c-x*s},{instant:true})
    }
    await frame()
    const current = measure()
    if (motion && current.sim !== last.sim) {
      motion.motionUpdates++
      poseIntervals.push(current.time - lastPose)
      lastPose = current.time
      if (current.submittedFrames === last.submittedFrames) motion.missedMotion++
    }
    times.push(current.time-last.time)
    cpu.push(current.cpuTotalMs-last.cpuTotalMs)
    last = current
  }
  times.sort((a,b) => a-b)
  cpu.sort((a,b) => a-b)
  const delta = key => last[key]-first[key]
  const avg = key => delta(key)/delta('frames')
  const ms = delta('time')
  // Read both counters on the same two animation frames. A round trip
  // to the browser can otherwise count extra draws while Play is running.
  const submitted = Number.isFinite(first.submittedFrames) ? delta('submittedFrames') : undefined
  const passes = {}
  for (const k of Object.keys(before)) passes[k] = window.floorPasses[k] - before[k]
  const cartonSpeed = trackCarton ? (controller.lastFrame.positions[0] - startX)/delta('sim') : undefined
  const gpu = delta('gpuFrames') > 0 ? delta('gpuTotalMs')/delta('gpuFrames') : null
  const p = (a,f) => a[Math.floor(f*a.length)]
  if (motion && poseIntervals.length) {
    poseIntervals.sort((a,b) => a-b)
    motion.poseHz = 1000 * motion.motionUpdates / ms
    motion.poseP95 = p(poseIntervals,.95)
    motion.poseP99 = p(poseIntervals,.99)
  }
  return {
    ...passes, ...motion, cartonSpeed,
    frames:delta('frames'), submitted, ms, fps:1000*delta('frames')/ms, frameP50:p(times,.5), frameP95:p(times,.95),
    cpuMean:avg('cpuTotalMs'), cpuP50:p(cpu,.5), cpuP95:p(cpu,.95), gpuMean:gpu, gpuFrames:delta('gpuFrames'),
    viewCpuPercent:100*delta('cpuTotalMs')/ms, gpuPassPercent:gpu && 100*gpu*(submitted ?? delta('frames'))/ms,
    draws:avg('draws'), writes:avg('writes'), uploadBytes:avg('bytes'), drawPath:last.drawPath,
    simRate:1000*delta('sim')/ms, cargo:controller.lastFrame?.count,
  }
}

// Count actual scene payloads before the host adds command headers. The
// same observer works on a saved production build that sends full rows.
export function monitorUploads() {
  const { viewer } = window.__oip.view.session
  const totals = window.sceneUploads = { packets: 0, geometry: 0, rows: 0, fullRows: 0, meshReferences: 0, textures: 0 }
  for (const key of ['geometry', 'texture_layer', 'texture_roughness', 'texture_image']) {
    const original = viewer[key]
    if (!original) continue
    Object.defineProperty(viewer, key, { configurable: true, value(...args) {
      if (key === 'geometry') {
        const bytes = args[0], u = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4)
        const first = (u[7] & 1 ? 48 : 32) + 11 * u[1] + u[2]
        totals.packets++
        totals.geometry += bytes.byteLength
        totals.rows += bytes.byteLength - 4 * (first + 8 * u[3] + u[6])
        totals.fullRows += u[4] * 96
        for (let j = 0; j < u[3]; j++) totals.meshReferences += u[first + 8 * j] >>> 31
      } else for (const arg of args) if (ArrayBuffer.isView(arg)) totals.textures += arg.byteLength
      return original.apply(this, args)
    } })
  }
}

export async function interactions() {
  const {view,store} = window.__oip
  const points = []
  for (const part of store.getState().scene.parts) {
    if (part.type !== 'part') continue
    const pos = view.partWorldPosition(part.id)
    if (!pos) continue
    const p = view.worldToScreen(...pos)
    if (p.visible) points.push({ ...p, source:part.id })
    if (points.length >= 96) break
  }
  const picks = [], change = [], applied = [], targets = []
  const host = window.__oipNative?.picks
  const ordered = [], direct = []
  // The desktop host reports where each query spent its time.
  const times = window.__oipNative?.times
  const reach = [], queue = [], wake = []
  const frame = () => new Promise(requestAnimationFrame)
  let hit = 0
  for (const point of points) {
    const queued = host?.ordered, clean = host?.direct
    const start = performance.now()
    const id = view.pickPart(point.x,point.y)
    const elapsed = performance.now() - start
    picks.push(elapsed)
    if (host?.ordered !== queued) ordered.push(elapsed)
    else if (host?.direct !== clean) direct.push(elapsed)
    if (times && (host.ordered !== queued || host.direct !== clean)) {
      const [a, b, c] = new Float64Array(times())
      reach.push(a), queue.push(b), wake.push(c)
    }
    targets.push([point.source,id])
    if (!id) continue
    hit++
    if (change.length >= 16) continue
    await frame()
    const click = performance.now()
    store.select(id)
    change.push(performance.now()-click)
    await frame()
    applied.push(performance.now()-click)
  }
  store.select(null)
  await frame()
  const distribution = a => {
    if (!a.length) return null
    const cold = a[0]
    a.sort((a,b)=>a-b)
    return {cold, p50:a[Math.floor(a.length*.5)],p95:a[Math.floor(a.length*.95)]}
  }
  const routes = host && { ordered: distribution(ordered), direct: distribution(direct),
    orderedSamples: ordered.length, directSamples: direct.length,
    ...(times && { stages: { reach: distribution(reach), queue: distribution(queue), wake: distribution(wake) } }) }
  return {samples:points.length,hits:hit,targets,pickMs:distribution(picks),routes,selectMs:distribution(change),nextFrameMs:distribution(applied)}
}

// The WebGL path has no WebGPU timestamp queries. Time the actual draw
// call, allowing the browser to submit each frame before reading the last query.
export function timeGL() {
  const { view } = window.__oip
  const host = view.session?.viewer ?? view
  const key = view.session?.viewer ? 'draw' : 'renderFrame'
  const canvas = view.session?.canvas ?? view.renderer.domElement
  const gl = canvas.getContext('webgl2')
  const ext = gl?.getExtension('EXT_disjoint_timer_query_webgl2')
  if (!ext) return false
  if (typeof host[key] !== 'function') throw Error('No frame entry point for '+key)
  const original = host[key]
  const descriptor = Object.getOwnPropertyDescriptor(host, key)
  const pending = []
  const start = performance.now()
  let active = false, calls = 0
  Object.defineProperty(host, key, { configurable: true, value(...args) {
    if (active) return Reflect.apply(original, this, args)
    active = true
    const query = gl.createQuery()
    calls++
    let result
    gl.beginQuery(ext.TIME_ELAPSED_EXT, query)
    try {
      result = Reflect.apply(original, this, args)
      return result
    } finally {
      gl.endQuery(ext.TIME_ELAPSED_EXT)
      // An unchanged Rust canvas returns false. Empty timer queries
      // would lower the reported cost of drawing a new image.
      if (key === 'draw' && result === false) gl.deleteQuery(query)
      else pending.push(query)
      active = false
    }
  } })
  window.readGL = async () => {
    if (descriptor) Object.defineProperty(host, key, descriptor)
    else delete host[key]
    const deadline = performance.now()+15000
    if (!calls) throw Error('No WebGL draws')
    if (!pending.length) return { gpuMean: null, gpuFrames: 0 }
    while (!gl.getQueryParameter(pending.at(-1), gl.QUERY_RESULT_AVAILABLE)) {
      if (performance.now() > deadline) throw Error('WebGL timer timed out')
      await new Promise(requestAnimationFrame)
    }
    const disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT)
    let ns = 0, longest = 0
    for (const query of pending) {
      const duration = gl.getQueryParameter(query, gl.QUERY_RESULT)
      longest = Math.max(longest, duration)
      ns += duration
      gl.deleteQuery(query)
    }
    // A wrapped timer can escape the driver's disjoint flag. No draw
    // can take longer than the entire batch including its readback.
    const queryWallMs = performance.now() - start, queryPeakMs = longest / 1e6
    if (disjoint || !Number.isFinite(ns) || ns <= 0 || queryPeakMs > queryWallMs) {
      return { gpuMean: null, gpuFrames: 0, queryWallMs, queryPeakMs,
        timerError: disjoint ? 'disjoint' : 'invalid duration' }
    }
    return { gpuMean: ns / pending.length / 1e6, gpuFrames: pending.length, queryWallMs, queryPeakMs }
  }
  return true
}
