// Run after verify-floor-reflections.mjs or floor-performance.mjs.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import sharp from 'sharp'
import { backendDifference } from './floor-metrics.mjs'

const root = process.env.OIP_VIEW_SHOTS ?? 'e2e/shots/floor'
// A second run can use a larger viewport with the same builds and camera poses.
const timingSets = ['', '-hd']
const captures = ['WebGPU','WebGL'].filter(b => existsSync(join(root,b,'measurements.json')))
const backends = ['WebGPU','WebGL'].filter(b => captures.includes(b) ||
  timingSets.some(s => existsSync(join(root,b,'performance'+s+'.json'))))
if (!backends.length) throw Error('No floor measurements or timing samples under '+root)
const names = { three: 'Three.js reference', before: 'Previous Rust', rust: 'Updated Rust', off: 'Reflections off' }
const groups = [
  ['Conveyors', ['scissors','grazing','ground','caster','roller','underside','rollA','rollB','held']],
  ['Warehouse', ['hall','wall','brace','door','sill','column','ceiling','deck','roofFinish','unlitDeck','turned']],
  ['Visibility', ['outside','cutaway','back','open','closed','noRoof','bare','noWalls','hidden','screened','exposed','rescreened']],
  ['Movement', ['enters','edge','above','isolated','left','right','returns','belt','t1','t3','t5']],
  ['Thin geometry and scale', ['fence','mesh','longWall','longCeiling','midCeiling','farCeiling','facility','inside','top','underBank','lowBank','polishedBank','polishedLow','polishedMid']],
  ['Lighting and finish', ['dim','bright','dimLamp','brightLamp','reset','smooth','matte','restored']],
]
const titles = {
  production: '2,000 parts and 500 moving cartons',
  rollerBank: '400 conveyors along the rollers',
  scissors: 'Scissor conveyor', grazing: 'Grazing angle', ground: 'Eye height 10.5 cm', caster: 'Wheel contacts',
  roller: 'Roller conveyor', underside: 'Underside', rollA: 'Powered rollers at 33 ms', rollB: 'Powered rollers at 100 ms',
  held: 'Paused at 100 ms', wall: 'Wall cross braces', hall: 'Warehouse', brace: 'Bracing', ceiling: 'Ceiling fixtures',
  column: 'Column and guard', door: 'Dock doors', sill: 'Door sill', turned: 'Rotated and raised floor',
  deck: 'Roof without walls', roofFinish: 'Polished roof reflection', unlitDeck: 'Roof removed',
  longWall: '250 m wall', longCeiling: 'Near end', midCeiling: 'Center of 250 m hall', farCeiling: 'Far end',
  fence: 'Safety fence', mesh: 'Wire mesh', facility: '400 conveyors', inside: '400 conveyors from above', top: 'Top view',
  underBank: 'Between conveyors', lowBank: 'Under rollers at 14 cm',
  polishedBank: 'Polished floor between conveyors', polishedLow: 'Polished floor at 14 cm',
  polishedMid: 'Under rollers, polished, 37 cm',
  enters: 'Visible source', edge: 'Partly visible', above: 'Source above the screen', isolated: 'Same object with the hall hidden', left: 'Camera left', right: 'Camera right',
  belt: 'Conveyor and robot', t1: 'After 1 second', t3: 'After 3 seconds', t5: 'After 5 seconds',
  screened: 'Behind the wall', exposed: 'Wall removed', rescreened: 'Wall restored', hidden: 'Hidden floor',
  outside: 'Camera outside', cutaway: 'Roof cutaway', back: 'Return inside', open: 'Doors raised', closed: 'Doors lowered',
  noRoof: 'Walls only', bare: 'No walls or roof', noWalls: 'Roof only', returns: 'Source back in view',
  smooth: 'Roughness 0.03', matte: 'Roughness 0.93', restored: 'Roughness 0.35',
  dim: 'Low light', bright: 'Bright light', dimLamp: 'Lights at low brightness', brightLamp: 'Lights at high brightness',
  reset: 'Default light',
  'scissors-static': 'Scissor conveyor at rest', 'facility-static': '400 conveyors at rest',
}
const sheets = {
  conveyors: ['scissors','grazing','underside'],
  structure: ['hall','wall','ceiling'],
  lights: ['longCeiling','midCeiling','farCeiling'],
  motion: ['t1','t3','t5'],
  offscreen: ['enters','edge','above','isolated'],
  scale: ['mesh','facility','inside'],
  dense: ['underBank','polishedBank','lowBank','polishedLow','polishedMid'],
}
const json = file => JSON.parse(readFileSync(file, 'utf8'))
const output = [`<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>OIP floor comparisons</title>
<style>
:root { color-scheme: dark; background: #14181d; color: #e0e6ed; font: 15px system-ui }
body { margin: 1.4rem }
h1 { font-weight: 600; font-size: 1.6rem }
h2 { font-size: 1.25rem; margin-top: 2rem }
p { max-width: 75ch; line-height: 1.5 }
a { color: #84dce8; text-decoration: none; margin-right: 1rem }
figure { margin: 0 0 1rem }
select { padding: .25rem; margin-left: .6rem; font: inherit; color: inherit; background: #192029; border: 1px solid #586370; border-radius: 4px }
@media(max-width: 720px) { figure section { grid-template-columns: 1fr } }
figcaption { font-weight: 600; padding: .75rem 0 }
section { display: grid; grid-template-columns: repeat(var(--columns), minmax(0,1fr)); gap: 6px }
section a { margin: 0 }
img { width: 100%; height: auto; display: block }
nav { display:flex; flex-wrap:wrap; gap: .5rem; padding: .75rem 0 }
strong { color: #b6c7d9; font-weight: 500 }
details { overflow-x: auto; margin: 1rem 0 }
summary { color: #84dce8; cursor: pointer }
table { border-collapse: collapse; font-variant-numeric: tabular-nums }
th, td { text-align: right; padding: .35rem .8rem }
th { text-align: left; font-weight: normal }
thead, tr:first-child { border-top: 1px solid #3a4853 }
tr.current { color: #a6ead2 }
</style><body><h1>OIP floor comparisons</h1>`]
if (captures.length) output.push(`<p>Open an image at native resolution to inspect a reflection. Each row uses one
camera pose and scene. The finish control only affects the new Rust renderer.
The original WebGL viewport had a different floor lighting path from WebGPU.
Pan RMS measures the remaining change in 8-bit color values after matching
the viewing rays across four camera rotations. Lower values indicate
a steadier image. The disabled view is a separate control at the starting pose.</p>
<script>
document.addEventListener('change', event => {
  const menu = event.target
  if (menu.tagName !== 'SELECT') return
  const figure = menu.closest('figure')
  for (const image of figure.querySelectorAll('section img')) {
    const path = image.dataset.base + menu.value + '.png'
    image.src = path
    image.parentElement.href = path
  }
})
</script>`)
output.push('<nav>')
for (const backend of backends) output.push(`<a href="#${backend}">${backend}</a>`)
output.push('</nav>')

async function sheet(dir, backend, labels, title, rows) {
  const width = 720, header = 44, gap = 4
  const parts = []
  let y = 0
  for (const row of rows) {
    let height
    for (const [i,label] of labels.entries()) {
      const { data, info } = await sharp(join(dir, label, row+'.png')).resize(width).png().toBuffer({ resolveWithObject: true })
      const left = (width+gap)*i
      height = info.height
      const caption = Buffer.from(`<svg width="${width}" height="${header}" xmlns="http://www.w3.org/2000/svg">
        <text x="12" y="29" fill="#e6ebef" font-family="sans-serif" font-size="21">${names[label]}</text>
        <text x="${width-12}" y="29" fill="#9ac6d4" font-family="sans-serif" font-size="19" text-anchor="end">${backend} / ${titles[row]}</text></svg>`)
      parts.push({ input: caption, top: y, left }, { input: data, top: y+header, left })
    }
    y += header+height
  }
  const create = { width: (width+gap)*labels.length-gap, height: y, channels: 3, background: '#192029' }
  await sharp({ create }).composite(parts).png().toFile(join(dir, title+'.png'))
}

function rollerPans(dir, backend, labels) {
  const rows = []
  for (const label of labels) {
    const file = join(dir, label, 'frames.json')
    if (!existsSync(file)) return
    const frames = json(file)
    const shots = [0, 1, 2].map(i => frames['roller-bank-' + i]?.rollers)
    if (!shots.every(Boolean)) return
    const peak = Math.max(...shots.flatMap(s => Object.values(s.pan)))
    const path = backend + '/' + label + '/roller-bank'
    rows.push(`<a href="${path}-0.png"><strong>${names[label]} / worst patch RMS ${peak.toFixed(2)}</strong>
      <img loading="lazy" data-base="${path}" width="1120" height="752" alt="${names[label]} roller banks" src="${path}-0.png"></a>`)
  }
  output.push(`<figure><figcaption>Roller highlights
    <label>Camera <select><option value="-0">Start</option><option value="-1">Tilt 0.58 mrad</option>
      <option value="-2">Tilt 1.10 mrad</option></select></label></figcaption>
    <p>Watch the back rows while changing the tilt. The score measures the largest change
    across five patches after matching the same rays. Lower values indicate less shimmer.</p>
    <section style="--columns: ${rows.length}">${rows.join('')}</section></figure>`)
}

function timings(dir, backend, suffix) {
  const name = 'performance' + suffix + '.json'
  const file = join(dir, name)
  if (!existsSync(file)) return
  const rows = json(file)
  if (!rows.length) return
  for (const row of rows) row.drawHz = 1000 * row.submitted / row.ms
  const median = (items, key, scale = 1) => {
    const xs = items.map(r => r[key]).filter(Number.isFinite).sort((a,b) => a-b)
    if (!xs.length) return '&#8212;'
    return ((xs[xs.length >> 1] + xs[(xs.length - 1) >> 1]) / (2 * scale)).toFixed(2)
  }
  const limit = rows[0].maxHostCpu
  const canvas = rows[0].width && rows[0].height ? ' at '+rows[0].width+' by '+rows[0].height+' pixels' : ''
  output.push(`<details id="${backend}-timing${suffix}"${captures.includes(backend) ? '' : ' open'}><summary>Frame timing and memory${canvas}</summary>
    <p>Median across runs, with ${median(rows, 'frames')} frames per run.
    CPU measures the view. Main measures all tasks on the browser main thread.
    View Hz counts updates. Draw Hz counts new images submitted during those updates.
    GPU time measures an active draw and can overlap with CPU work.
    GPU memory is estimated from live buffers and textures. Host CPU measures the
    whole computer, including other programs. A dash indicates
    an unavailable reading. In a stationary scene the browser can reuse the last image
    without drawing. See ${name} for individual runs.
    Invalid WebGL timer batches are excluded and repeated.</p>
    ${limit < 100 ? `<p>Samples above ${limit}% host CPU during the main measurement or a separate WebGL timer measurement are repeated. The original attempts are in contended${suffix}.json.</p>` : ''}
    <table><thead><tr><th>Scene</th><th>Renderer</th><td>CPU ms</td><td>Main ms</td><td>GPU ms</td>
    <td>View Hz</td><td>Draw Hz</td><td>P95 frame ms</td><td>Buffers MB</td><td>Textures MB</td><td>Heap MB</td><td>Host CPU %</td></tr></thead>`)
  for (const key of Object.keys(titles)) {
    if (!rows.some(r => r.name === key)) continue
    output.push('<tbody>')
    for (const [label,title] of Object.entries(names)) {
      const samples = rows.filter(r => r.label === label && r.name === key)
      if (!samples.length) continue
      const values = ['cpuMean','task','gpuMean','fps','drawHz','frameP95','buffers','textures','heap','cpuBusy'].map(k =>
        median(samples, k, ['buffers','textures','heap'].includes(k) ? 1e6 : 1))
      output.push(`<tr class="${label === 'rust' ? 'current' : ''}"><th>${titles[key]}</th><th>${title}</th>
        <td>${values.join('</td><td>')}</td></tr>`)
    }
    output.push('</tbody>')
  }
  output.push('</table>')
  for (const key of new Set(rows.filter(r => r.name === 'production' || Number.isFinite(r.motionUpdates)).map(r => r.name))) {
    const line = rows.filter(r => r.name === key)
    const counters = [['simRate', 'Simulation speed']]
    if (key === 'production') counters.push(['cartonSpeed', 'Carton m/s'])
    const tracked = line.some(r => Number.isFinite(r.motionUpdates))
    if (tracked) counters.push(['motionUpdates', 'New poses'], ['missedMotion', 'Undrawn poses'])
    if (line.some(r => Number.isFinite(r.poseHz))) counters.push(['poseHz', 'Pose Hz'], ['poseP95', 'P95 pose gap ms'])
    if (line.some(r => Number.isFinite(r.poseP99))) counters.push(['poseP99', 'P99 pose gap ms'])
    if (backend === 'WebGPU') counters.push(
      ['uploadBytes', 'Buffer kB/update', 1000], ['shadows', 'Shadow draws'],
      ['fixed', 'Stationary captures'], ['copies', 'Depth copies'],
      ['shell', 'Warehouse captures'], ['mirror', 'Equipment draws'])
    output.push(`<p><strong>${titles[key]}</strong>. Simulation speed is simulated seconds per real second.
      ${tracked ? 'Each display interval with a new simulation time counts as one new pose. A pose counts as undrawn if that interval had no new image. Pose gaps measure time between those updates, including refreshes with no new pose.' : ''}
      ${backend === 'WebGPU' ? 'Buffer traffic counts WebGPU queue writes. Pass counts are medians per run, after warmup.' : ''}</p>
      <table><thead><tr><th>Renderer</th>${counters.map(([,label]) => '<td>'+label+'</td>').join('')}</tr></thead><tbody>`)
    for (const [label,title] of Object.entries(names)) {
      const samples = line.filter(r => r.label === label)
      if (!samples.length) continue
      const values = counters.map(([key,,scale]) => median(samples, key, scale))
      output.push(`<tr class="${label === 'rust' ? 'current' : ''}"><th>${title}</th><td>${values.join('</td><td>')}</td></tr>`)
    }
    output.push('</tbody></table>')
  }
  output.push('</details>')
}


if (captures.length === 2) {
  output.push(`<details><summary>WebGPU and WebGL agreement</summary>
    <p>For each backend, subtract the image with reflections off.
    The differences below compare those two reflection contributions in 8-bit RGB levels.
    Only channels affected on at least one backend are counted.</p>
    <table><thead><tr><th>Scene</th><td>Channels</td><td>Mean absolute difference</td>
    <td>Difference over 5</td></tr></thead><tbody>`)
  for (const key of ['scissors','grazing','ground','caster','roller','smooth','mesh','hall',
    'ceiling','farCeiling','above','t1','t3','t5','facility','inside','top','underBank','lowBank','polishedBank','polishedLow','polishedMid']) {
    if (!['WebGPU','WebGL'].every(b => existsSync(join(root,b,'rust',key+'.png')))) continue
    const { samples, mean, over5 } = await backendDifference(root, key)
    output.push(`<tr><th>${titles[key]}</th><td>${samples}</td><td>${mean.toFixed(3)}</td>
      <td>${over5.toFixed(3)}%</td></tr>`)
  }
  output.push('</tbody></table></details>')
}

for (const backend of backends) {
  const dir = join(root, backend)
  output.push(`<h2 id="${backend}">${backend}</h2><nav>`)
  const logs = timingSets.flatMap(s => ['performance','contended','invalid-timers'].map(k => k + s + '.json'))
  for (const link of ['measurements.json', ...logs, 'rust/frames.json']) {
    if (existsSync(join(dir, link))) output.push(`<a href="${backend}/${link}">${link}</a>`)
  }
  output.push('</nav>')
  for (const suffix of timingSets) timings(dir, backend, suffix)
  if (!captures.includes(backend)) continue
  const data = json(join(dir, 'measurements.json'))
  const labels = Object.keys(names).filter(key => key in data)
  output.push('<nav>')
  for (const [i,[heading]] of groups.entries()) output.push(`<a href="#${backend}-${i}">${heading}</a>`)
  output.push('</nav><nav>')
  if (labels.length === 1) labels.push('off')
  for (const [title,keys] of Object.entries(sheets)) {
    const available = keys.filter(k => k in data.rust)
    if (!available.length) continue
    await sheet(dir, backend, labels, title, available)
    output.push(`<a href="${backend}/${title}.png">${title}.png</a>`)
  }
  output.push('</nav>')
  for (const [i,[heading,cases]] of groups.entries()) {
    output.push(`<h2 id="${backend}-${i}">${backend} / ${heading}</h2>`)
    if (cases.includes('facility')) rollerPans(dir, backend, labels)
    for (const k of cases) {
      if (!(k in data.rust)) continue
      const pans = data.rust[k].pans
      let controls = ''
      if (pans?.length && !labels.includes('off')) {
        const options = pans.map(({ rms }, i) =>
          `<option value="-${i}">Pan ${i+1} &middot; updated RMS ${rms.toFixed(2)}</option>`)
        controls = `<label>Camera <select><option value="">Start</option>${options.join('')}<option value="-back">Return</option></select></label>`
      }
      output.push(`<figure><figcaption>${titles[k]} <a href="${backend}/off/${k}.png">off</a>${controls}</figcaption>
        <section style="--columns: ${labels.length}">`)
      for (const label of labels) {
        const path = backend+'/'+label+'/'+k+'.png'
        const rms = data[label]?.[k]?.rms
        const peak = data[label]?.[k]?.peakRms
        const detail = rms === undefined ? '' : ' / pan RMS '+rms.toFixed(2) +
          (peak === undefined ? '' : ' / worst '+peak.toFixed(2))
        output.push(`<a href="${path}"><strong>${names[label]}${detail}</strong>
          <img loading="lazy" data-base="${backend}/${label}/${k}" width="1120" height="752" alt="${names[label]} ${titles[k]}" src="${path}"></a>`)
      }
      output.push('</section></figure>')
    }
  }
}
writeFileSync(join(root, 'index.html'), output.join('\n')+'\n</body></html>\n')
console.log('Floor comparisons', join(root, 'index.html'))
