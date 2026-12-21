import assert from 'node:assert/strict'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import sharp from 'sharp'

// Regions below the real equipment. An overhead view containing mostly
// rollers would measure the visible machine instead of its floor image.
export const regions = {
  scissors: [.07, .691, .93, .89],
  ground: [.05, .56, .95, .91],
  caster: [.05, .705, .96, .94],
  smooth: [.07, .691, .93, .89],
  grazing: [.04, .55, .94, .786],
  mesh: [.08, .572, .92, .956],
  underside: [.075, .662, .93, .954],
  hall: [.06, .567, .94, .875],
  facility: [.22, .735, .86, .946],
  underBank: [.15, .48, .85, .82],
  lowBank: [.17, .675, .92, .94],
  polishedBank: [.15, .48, .85, .82],
  polishedLow: [.17, .675, .92, .94],
  polishedMid: [.17, .72, .92, .94],
  ceiling: [.04, .13, .95, .93],
  midCeiling: [.04, .13, .95, .93],
}

const dot = (a, b) => a[0]*b[0] + a[1]*b[1] + a[2]*b[2]
function basis(p) {
  const x = p.tx-p.px, y = p.ty-p.py, z = p.tz-p.pz
  const h = Math.hypot(x, z), d = Math.hypot(x, y, z)
  return [[-z/h, 0, x/h], [-y*x/(h*d), h/d, -y*z/(h*d)], [x/d, y/d, z/d]]
}

// For a pure rotation every ray has a unique match, including a ray
// reflected by the slab. Bilinearly sample that ray in the new view.
export function panError(a, b, pose, next, region, minChannels = 10000) {
  const { width: w, height: h, data } = a
  const f = h/(2*Math.tan(25*Math.PI/180))
  const before = basis(pose)
  const [rx, ry, rz] = basis(next).map(row => before.map(v => dot(v, row)))
  let count = 0, sq = 0, large = 0
  const [x0, y0, x1, y1] = bounds(a, region)
  for (let y = y0; y < y1; y++) {
    const v = h*.5-y-.5
    for (let x = x0; x < x1; x++) {
      const u = x+.5-w*.5
      const scale = f/(rz[0]*u+rz[1]*v+rz[2]*f)
      const s = (rx[0]*u+rx[1]*v+rx[2]*f)*scale+w*.5-.5
      const t = h*.5-.5-(ry[0]*u+ry[1]*v+ry[2]*f)*scale
      if (s < 0 || s >= w-1 || t < 0 || t >= h-1) continue
      const ix = Math.floor(s), iy = Math.floor(t), dx = s-ix, dy = t-iy
      let k = 3*(iy*w+ix)
      for (let j = 0; j < 3; j++, k++) {
        const r = b.data, l = k+3*w
        const top = r[k]+dx*(r[k+3]-r[k])
        const bottom = r[l]+dx*(r[l+3]-r[l])
        const diff = data[3*(y*w+x)+j] - (top+dy*(bottom-top))
        count++
        sq += diff*diff
        if (Math.abs(diff) > 5) large++
      }
    }
  }
  assert.ok(count >= minChannels)
  return { rms: Math.sqrt(sq/count), over5: 100*large/count }
}

async function read(output, label, name) {
  const { data, info } = await sharp(join(output, label, name+'.png')).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  return { data, width: info.width, height: info.height }
}

function bounds(image, [l, t, r, b]) {
  return [Math.round(l*image.width), Math.round(t*image.height), Math.round(r*image.width), Math.round(b*image.height)]
}

function patch(image, [x, y], radius = 12) {
  const { width, height } = image
  assert.ok(x >= radius && x < width-radius && y >= radius && y < height-radius, 'Patch outside image '+[x, y])
  return [(x-radius)/width, (y-radius)/height, (x+radius)/width, (y+radius)/height]
}

// Compare with the same slab and camera with reflections disabled. Keep
// chroma separate so a brighter slab cannot pass as a reflected carton.
function difference(a, b, region) {
  const [x0, y0, x1, y1] = bounds(a, region)
  const size = (x1-x0)*(y1-y0)
  let sum = 0, red = 0, max = 0, dx = 0, dy = 0, high = 0, luma = 0
  let detail = 0
  const stride = 3*a.width
  const p = a.data, q = b.data
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const i = y*stride + 3*x
    red += (p[i]-p[i+2]) - (q[i]-q[i+2])
    luma += p[i+1]
    // Compare the reflected signal three pixels apart. The underlying
    // concrete has texture, even when the floor is completely matte.
    if (x >= x0+3) detail += Math.abs((p[i+1]-q[i+1]) - (p[i-8]-q[i-8]))
    dx += Math.abs(p[i+1]-p[i-2])
    dy += Math.abs(p[i+1]-p[i+1-stride])
    for (let j = i; j < i+3; j++) {
      const d = Math.abs(p[j] - q[j])
      sum += d
      if (d > 10) high++
      max = Math.max(d, max)
    }
  }
  return { mean: sum/(size*3), detail: detail/size, red: red/size, max, dx: dx/size, dy: dy/size, high: high/(3*size), luma: luma/size }
}

export async function measure(results, output) {
  const data = {}
  for (const [label, book] of Object.entries(results)) {
    const rows = {}
    if (label !== 'off') data[label] = rows
    for (const [name, frame] of Object.entries(book)) {
      const ref = results.rust[name]
      const id = label+' '+name
      assert.deepEqual([frame.width, frame.height], [ref.width, ref.height], id+' viewport')
      assert.equal(frame.brightness, ref.brightness, id+' brightness')
      assert.equal(frame.floorRoughness, ref.floorRoughness, id+' roughness')
      for (const k in ref.pose) assert.ok(Math.abs(ref.pose[k]-frame.pose[k]) < .001, id+' '+k)
      if (ref.time !== undefined) assert.ok(Math.abs(ref.time-frame.time) < .0001, id+' time')
      if (ref.box) {
        assert.ok(frame.box && ref.box.every((x,i) => Math.abs(x-frame.box[i]) < .0001), id+' carton')
        assert.ok(Math.abs(ref.swivel-frame.swivel) < .0001, id+' robot')
      }
      if (label === 'off' || name.includes('-')) continue
      const a = await read(output, label, name)
      const off = label === 'rust' ? await read(output, 'off', name) : a
      assert.deepEqual([a.width, a.height], [off.width, off.height])
      const region = ['matte','restored'].includes(name) ? regions.smooth : regions[name] ?? [.06, .66, .94, .96]
      const row = rows[name] = difference(a, off, region)
      // Other renderers shade even the diffuse slab differently.
      if (label !== 'rust') rows[name] = { dx: row.dx, dy: row.dy, luma: row.luma }
      if (label === 'rust' && ['enters','edge','above','isolated','left','right','returns'].includes(name)) {
        row.signal = difference(a, off, patch(a, frame.marker, 7)).red
      }
      if (label === 'rust' && ['screened','exposed','rescreened'].includes(name)) {
        row.signal = difference(a, off, patch(a, frame.behind)).red
      }
      if (label === 'rust' && frame.carton) {
        row.signal = difference(a, off, patch(a, frame.carton)).red
        const other = book[name === 't1' ? 't5' : 't1'].carton
        row.vacated = difference(a, off, patch(a, other)).red
      }
      if (regions[name]) {
        const samples = []
        for (let i = 0; book[name+'-'+i]; i++) {
          const key = name+'-'+i
          samples.push(panError(a, await read(output, label, key), frame.pose, book[key].pose, region))
        }
        for (const metric of ['rms', 'over5']) {
          rows[name][metric] = samples.reduce((n, e) => n+e[metric], 0)/samples.length
        }
        rows[name].pans = samples
        rows[name].peakRms = Math.max(...samples.map(s => s.rms))
        rows[name].peakOver5 = Math.max(...samples.map(s => s.over5))
        rows[name].drift = difference(a, await read(output, label, name+'-back'), region).mean
      }
    }
  }
  writeFileSync(join(output, 'measurements.json'), JSON.stringify(data, (_, v) =>
    typeof v === 'number' ? Math.round(v*10000)/10000 : v, 2)+'\n')
  return data
}

// These limits are deliberately looser than the reference pans. A flat,
// unreflected slab has little motion error, so check real features too.
export async function checkFloor(results, output, gl) {
  const data = await measure(results, output)
  const frame = results.rust
  const row = data.rust
  const evidence = {}
  const failures = []
  const check = (name, value, min, max = Infinity) => {
    evidence[name] = +value.toFixed(4)
    if (!(value >= min && value <= max)) failures.push(name+' '+value+' outside ['+min+', '+max+']')
  }
  for (const k of Object.keys(row)) {
    const r = row[k]
    if (['bare', 'noRoof', 'hidden', 'unlitDeck'].includes(k)) {
      check(k+' with no reflector', r.mean, 0, .08)
      check(k+' residual peak', r.max, 0, 2)
    } else if (k === 'isolated') {
      check('isolated reflected block', r.signal, 5)
    } else {
      check(k+' reflected detail', r.mean, .3)
    }
    if (!regions[k]) continue
    check(k+' motion RMS', r.rms, 0, 1.65)
    check(k+' percent unstable', r.over5, 0, 2)
    // A single pop can hide in the average across the four rotations.
    check(k+' worst pan RMS', r.peakRms, 0, 2.15)
    check(k+' worst pan percent unstable', r.peakOver5, 0, 2.75)
    check(k+' return', r.drift, 0, .4)
    console.log(k, 'pan RMS', r.rms.toFixed(2), 'over 5', r.over5.toFixed(2)+'%')
  }
  check('streaks under scissor conveyor', row.scissors.dx, .05, 1.2)
  check('vertical bias', row.scissors.dx/row.scissors.dy, 0, 1.8)
  check('lighting', row.bright.luma-row.dim.luma, 25)
  for (const name of ['smooth', 'polishedBank', 'polishedLow', 'polishedMid']) {
    assert.equal(frame[name].floorRoughness, .03, name+' finish')
  }
  check('roughness contrast', row.smooth.detail/row.matte.detail, 3)
  const sharpness = r => r.detail/r.mean
  check('roughness blur', sharpness(row.smooth)/sharpness(row.restored), 1.25)
  check('roughness falloff', row.matte.mean/row.restored.mean, .005, .38)
  check('reflected lamps', row.ceiling.max, 15)
  check('independent roof', row.noWalls.max, 12)

  // Landmarks in the fixed 1120 x 752 drawing area. Use the same
  // region of the unpolished image to cancel albedo and contact shadows.
  const feature = async (name, radius = 8) => {
    const a = await read(output, 'rust', name)
    const off = await read(output, 'off', name)
    return (x,y) => difference(a, off, patch(a, [x*a.width/1120,y*a.height/752], radius))
  }
  const wall = await feature('wall')
  const panel = wall(489,462).mean
  const post = panel-wall(250,500).mean
  check('structural upright', post, 4)
  check('brace crossing', panel-wall(515,576).mean, 4)
  const longWall = await feature('longWall')
  const farPost = longWall(489,462).mean-longWall(250,500).mean
  check('long wall post', farPost, 4)
  check('post contrast at five times the wall length', farPost / post, .83, 1.2)
  check('long wall brace', longWall(489,462).mean-longWall(515,576).mean, 4)
  check('left brace', panel-wall(372,462).mean, 1.5)
  check('right brace', panel-wall(671,462).mean, 1.5)
  const roof = await feature('ceiling')
  // Projected centres from the 13.526 m fixture plane of the five-bay hall.
  for (const name of ['ceiling', 'longCeiling', 'midCeiling', 'farCeiling']) {
    const light = name === 'ceiling' ? roof : await feature(name)
    for (const [x,y] of [[531,484],[482,257],[890,427]]) {
      check(name+' reflected lamp '+x, light(x,y).mean-light(x,y+41).mean, 6)
    }
  }
  check('upper framing', roof(511,206).mean-roof(592,206).mean, .5)
  // In the open 120 m canopy these three joists run behind no walls.
  for (const name of ['deck', 'roofFinish']) {
    const deck = await feature(name, 3)
    const samples = [[655,402,678,404], [624,435,651,437], [578,483,610,487]]
    const contrast = samples.reduce((sum,[u,v,x,y]) => sum + deck(u,v).mean - deck(x,y).mean, 0)
    check(name+' beam contrast', contrast / samples.length, name === 'deck' ? .3 : 1)
  }
  check('column guard', (await feature('column'))(559,490).red, 10)
  check('raised dock door', (await feature('open'))(400,548).red-(await feature('door'))(400,548).red, 1)
  for (const [a,b] of [['scissors','restored'], ['hall','reset'], ['hall','back'], ['door','closed'], ['enters','returns']]) {
    const diff = difference(await read(output, 'rust', a), await read(output, 'rust', b), [.06,.65,.94,.96])
    check(a+' after '+b, diff.mean, 0, .4)
  }

  check('object behind a solid wall', row.screened.signal, -Infinity, 1)
  check('outside object exposed', row.exposed.signal, 8)
  check('object hidden again', row.rescreened.signal, -Infinity, 1)
  assert.ok(frame.outside.sides.px && frame.outside.sides.pz, 'camera beyond two walls')
  assert.equal(frame.cutaway.roofHidden, true)
  assert.equal(frame.back.roofHidden, false)
  assert.ok(Object.values(frame.back.sides).every(v => !v), 'walls restored')
  check('source visible', frame.enters.bottom[1], 0)
  check('source offscreen', frame.above.bottom[1], -Infinity, -10)
  for (const name of ['enters','edge','above','returns']) {
    check(name+' raised red block', row[name].signal, 5)
    check(name+' edge continuity', Math.abs(row[name].signal-row.enters.signal), 0, 2)
  }
  // A dim reflection of a solid object still covers the background.
  // Removing the hall should only change the exposed concrete beside it.
  const above = await read(output, 'rust', 'above')
  const isolated = await read(output, 'rust', 'isolated')
  const [x,y] = frame.above.marker
  check('reflection through solid block', difference(above, isolated, patch(above, [x,y], 7)).mean, 0, .15)
  check('wall beside block', difference(above, isolated, patch(above, [x+285,y], 30)).mean, 1)
  // Both frames have identical silhouettes. Only the UVs on the shafts move.
  const change = async (label, a, b, area) =>
    difference(await read(output, label, a), await read(output, label, b), area).mean
  const beneath = [.04, .8, .96, .99]
  check('roller rotation', await change('rust', 'rollA', 'rollB', [.04,.01,.96,.13]), .1)
  check('roller reflection', await change('rust', 'rollA', 'rollB', beneath), .005, .4)
  check('motion without reflections', await change('off', 'rollA', 'rollB', beneath), 0, .002)
  check('paused roller', await change('rust', 'rollB', 'held', beneath), 0, .002)
  check('source offscreen left', frame.left.bottom[1], -Infinity, -10)
  check('source offscreen right', frame.right.bottom[1], -Infinity, -10)
  check('dolly left', row.left.signal, 6)
  check('dolly right', row.right.signal, 6)
  check('reflected displacement', frame.left.marker[0]-frame.right.marker[0], 410)
  check('travel', frame.t5.box[0]-frame.t1.box[0], 3.3, 3.5)
  check('swivel', frame.t3.swivel-frame.t1.swivel, 1.5)
  const arm = {}
  for (const name of ['t1','t3','t5']) {
    check(name+' reflected carton', row[name].signal, 4)
    check(name+' vacated position', row[name].vacated, -Infinity, 3)
    arm[name] = (await feature(name))(776,690).red
  }
  check('robot movement', arm.t3-arm.t1, 2)
  check('robot return', Math.abs(arm.t1-arm.t5), 0, 1)
  if (!gl) {
    const count = (a, b, key = 'shell') => frame[b].passes[key]-frame[a].passes[key]
    check('warehouse capture', frame.scissors.passes.shell, 1)
    check('mirror pass', frame.scissors.passes.mirror, 1)
    for (const [a,b] of [['scissors','restored'], ['wall','closed'], ['belt','t5'], ['facility','top'], ['longWall','farCeiling']]) {
      check('warehouse redraws '+a+' to '+b, count(a,b), 0, 0)
    }
    check('roughness recapture', count('smooth-back','restored','mirror'), 0, 0)
    check('roller capture', count('rollA','rollB','mirror'), 1, 1)
    check('paused capture', count('rollB','held','mirror'), 0, 0)
    check('roller warehouse', count('roller','held'), 0, 0)
    check('moving equipment', count('belt','t5','mirror'), 3)
    check('finish recapture', count('deck','roofFinish'), 0, 0)
    check('no equipment to reflect', count('deck','unlitDeck','mirror'), 0, 0)
    check('remove roof', count('closed','noRoof'), 1, 1)
    check('remove walls', count('noRoof','bare'), 1, 1)
    check('restore roof', count('bare','noWalls'), 1, 1)
    check('disabled mirror', results.off.top.passes.mirror, 0, 0)
    check('disabled warehouse', results.off.top.passes.shell, 0, 0)
  }
  assert.deepEqual(failures, [], failures.join('\n'))
  console.log('PASS', Object.keys(evidence).length, 'floor checks across', Object.keys(frame).length, 'views in', output)
  return data
}

// Compare reflection contributions. A direct comparison of the two
// images also measures differences in ordinary mesh and shadow rendering.
export async function backendDifference(root, name) {
  const contribution = async backend => {
    const dir = join(root, backend)
    const on = await read(dir, 'rust', name)
    const off = await read(dir, 'off', name)
    assert.deepEqual([on.width, on.height], [off.width, off.height])
    return { width: on.width, height: on.height, a: on.data, b: off.data }
  }
  const gpu = await contribution('WebGPU')
  const gl = await contribution('WebGL')
  assert.deepEqual([gpu.width, gpu.height], [gl.width, gl.height])
  let samples = 0, error = 0, large = 0
  for (let i = 0; i < gpu.a.length; i++) {
    const x = gpu.a[i] - gpu.b[i]
    const y = gl.a[i] - gl.b[i]
    if (!x && !y) continue
    const difference = Math.abs(x - y)
    samples++
    error += difference
    if (difference > 5) large++
  }
  return { samples, mean: error / Math.max(1, samples), over5: 100 * large / Math.max(1, samples) }
}
