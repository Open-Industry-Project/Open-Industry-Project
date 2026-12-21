// node e2e/probes/fidelity-gallery.mjs [capture-directory] [--sheet]
// Keep the original PNGs next to index.html so the gallery also opens from disk.
import { deepStrictEqual } from 'node:assert'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import sharp from 'sharp'

const root = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? process.env.OIP_VIEW_SHOTS ?? 'e2e/out/fidelity'
const titles = {
  overview: 'Palletizer overview', shoulder: 'Robot shoulder', elbow: 'Elbow joint', wrist: 'Wrist and gripper',
  conveyor: 'Roller bed', rail: 'Rails and fasteners', guards: 'Belt and sideguards', stand: 'Support frame',
  bearing: 'Roller bearings', transfer: 'Chain transfer', recessed: 'Transfer lowered', raised: 'Transfer raised',
  belowBed: 'Under the transfer', incline: 'Incline and leg spacing',
  bracket: 'Leg mounting bracket', underside: 'Lower flange clearance',
  junction: 'Belt to roller junction', dispenser: 'Pallet dispenser', forks: 'Dispenser carriage',
  hoist: 'Magazine drive', wrapper: 'Stretch wrapper', film: 'Film carriage', drive: 'Wrapper drive',
  turntable: 'Turntable', rim: 'Turntable rim', cases: 'Cartons', pallet: 'Pallet boards',
  truck: 'AGV', rack: 'Storage rack', walk: 'At eye level', docks: 'Loading docks',
  interior: 'Warehouse interior', hall: 'Warehouse structure', facility: 'Factory overview', factory: 'Reference grid',
}
const engines = []
for (const dir of ['WebGPU', 'WebGL2', 'WebGL']) {
  const folders = ['before', 'after'].map(side => join(root, dir, side))
  if (!folders.every(existsSync)) continue
  const [before, after] = folders.map(folder => {
    const log = join(folder, 'run-0.json')
    return existsSync(log) ? JSON.parse(readFileSync(log, 'utf8')) : {}
  })
  const files = new Set(folders.flatMap(folder => readdirSync(folder).filter(f => /^[\w-]+\.png$/.test(f)).sort()))
  const shots = []
  for (const key of new Set([...Object.keys(titles), ...[...files].map(f => f.slice(0, -4))])) {
    if (!files.has(key + '.png')) continue
    const paths = folders.map(folder => join(folder, key + '.png'))
    if (!paths.every(existsSync)) {
      console.warn('Skipping incomplete pair', dir, key)
      continue
    }
    const pose = log => log.cameras?.[key] ?? log[key]?.camera ?? (key === 'facility' ? log.facility : undefined)
    if (pose(before) && pose(after)) deepStrictEqual(pose(before), pose(after), 'Different camera poses for ' + dir + '/' + key)
    const [a, b] = await Promise.all(paths.map(path => sharp(path).metadata()))
    if (a.width !== b.width || a.height !== b.height) throw Error('Different frame sizes for ' + dir + '/' + key)
    shots.push({ key, title: Object.hasOwn(titles, key) ? titles[key] : key.replaceAll('-', ' '), w: a.width, h: a.height })
  }
  if (shots.length) engines.push({ dir, shots })
}
if (!engines.length) throw Error('No matching before and after PNGs in ' + root)

function gallery(engines) {
  const $ = id => document.getElementById(id)
  const [api, first] = location.hash.slice(1).split('/')
  let active, index
  const range = $('range')
  const frame = $('frame')
  const image = (key, side) => active.dir + '/' + side + '/' + key + '.png'
  const number = n => String(n).padStart(2, '0')

  function show(i) {
    const shots = active.shots
    index = (i + shots.length) % shots.length
    const { key, title, w, h } = shots[index]
    $('title').textContent = title
    $('count').textContent = number(index + 1) + ' / ' + number(shots.length)
    $('size').textContent = w + ' × ' + h
    frame.style.setProperty('--aspect', w / h)
    for (const side of ['before', 'after']) {
      const src = image(key, side)
      $(side).alt = title + ' ' + side
      $(side).src = src
      $(side + 'File').href = src
    }
    const current = $('views').children[index]
    for (const b of $('views').children) b.setAttribute('aria-current', String(current === b))
    current.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    history.replaceState(null, '', '#' + active.dir + '/' + key)
  }
  function select(engine, key) {
    active = engine
    for (const b of $('engines').children) b.setAttribute('aria-pressed', String(b.value === engine.dir))
    $('views').replaceChildren()
    for (const [i, shot] of active.shots.entries()) {
      const b = document.createElement('button')
      const thumb = new Image()
      thumb.src = image(shot.key, 'after')
      thumb.alt = ''
      thumb.loading = 'lazy'
      b.append(thumb, shot.title)
      b.onclick = () => show(i)
      $('views').append(b)
    }
    show(Math.max(0, active.shots.findIndex(s => s.key === key)))
  }
  for (const engine of engines) {
    const b = document.createElement('button')
    b.value = engine.dir
    b.textContent = engine.dir === 'WebGPU' ? 'WebGPU' : 'WebGL 2'
    b.onclick = () => select(engine, active.shots[index].key)
    $('engines').append(b)
  }
  function mode(value) {
    frame.dataset.mode = value
    for (const b of $('modes').children) b.setAttribute('aria-pressed', String(value === b.value))
    range.disabled = value !== 'split'
  }
  for (const b of $('modes').children) b.onclick = () => mode(b.value)
  $('previous').onclick = () => show(index - 1)
  $('next').onclick = () => show(index + 1)
  $('expand').onclick = () => {
    const expanded = document.body.classList.toggle('expanded')
    $('expand').setAttribute('aria-pressed', String(expanded))
    $('expand').textContent = expanded ? 'Exit full view' : 'Full view'
    if (!expanded) $('views').children[index].scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }
  range.oninput = () => {
    frame.style.setProperty('--split', range.value + '%')
    range.setAttribute('aria-valuetext', range.value + '% before, ' + (100 - range.value) + '% after')
  }
  document.addEventListener('keydown', e => {
    if (e.ctrlKey || e.metaKey || e.altKey) return
    switch (e.key.toLowerCase()) {
      case 'arrowleft':
      case 'arrowright':
        if (range.disabled || e.target === range) return
        range.focus()
        range.stepUp(e.key === 'ArrowRight' ? 1 : -1)
        range.oninput()
        break
      case 'b': mode('before'); break
      case 's': mode('split'); range.focus(); break
      case 'a': mode('after'); break
      case '[': show(index - 1); break
      case ']': show(index + 1); break
      case 'f': if (!e.repeat) $('expand').click(); break
      case 'escape': if (document.body.classList.contains('expanded')) $('expand').click(); break
      default: return
    }
    e.preventDefault()
  })
  range.oninput()
  mode('split')
  select(engines.find(e => e.dir === api) ?? engines[0], first)
}

const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Industrial assets · Open Industry Project</title>
<style>
:root{color-scheme:dark;--bg:#14181c;--line:#313941;--text:#f3f5f7;--muted:#a8b3bd;--accent:#ffb366;
  font:14px/1.4 "Segoe UI",system-ui,sans-serif;background:var(--bg);color:var(--text)}
*{box-sizing:border-box}
body{margin:0;display:grid;grid-template-rows:auto minmax(0,1fr);height:100vh;height:100dvh}
header,footer,.row,.group,.controls{display:flex;align-items:center;gap:10px}
header{padding:14px 22px;border-bottom:1px solid var(--line)}
header svg{color:var(--accent);width:25px}
strong{font-size:16px;letter-spacing:-.02em}
small,.meta,footer{font-size:13px;color:var(--muted)}
small{padding-left:14px;margin-left:5px;border-left:1px solid var(--line)}
button,a{font:inherit;color:inherit;border:none;cursor:pointer;background:none}
button{min-height:34px;border-radius:5px;font-weight:550;padding:5px 12px;white-space:nowrap}
button:hover{background:#303940}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.group{border-radius:8px;background:#090c0f;padding:3px;gap:2px}
.group button{font-size:13px;color:var(--muted);min-height:31px}
.group [aria-pressed=true]{color:var(--text);background:#37414a}
#engines{margin-left:auto}
main{display:grid;grid-template-columns:228px minmax(0,1fr);min-height:0}
aside{display:flex;flex-direction:column;min-height:0;border-right:1px solid var(--line)}
.caption{font:600 11px/1.4 system-ui;letter-spacing:.13em;text-transform:uppercase;color:var(--muted);padding:21px 19px 10px}
nav{overflow:auto;scrollbar-width:thin;padding:4px 9px 10px;scrollbar-color:#4a545e transparent}
nav button{width:100%;display:flex;align-items:center;gap:11px;padding:7px 9px;text-align:left;white-space:normal;
  font-size:13px;border:1px solid transparent;margin-bottom:3px}
nav img{width:57px;height:39px;object-fit:cover;border-radius:3px;background:#272d33}
nav [aria-current=true]{color:var(--accent);border-color:#835b34;background:#35291f}
section{display:grid;grid-template-rows:auto minmax(0,1fr) auto;min-width:0;min-height:0}
.controls{padding:15px 20px;flex-wrap:wrap}
.row{gap:6px}
#previous,#next{font-size:24px;line-height:1;padding:0;width:34px;background:#252c32}
#previous:hover,#next:hover{background:#40494f}
.meta{font:13px ui-monospace,Consolas,monospace;font-variant-numeric:tabular-nums;white-space:nowrap}
h1{font-size:clamp(16px,2vw,21px);font-weight:600;margin:0;letter-spacing:-.02em}
#modes{margin-left:auto}
#expand{border:1px solid #424b53;font-size:13px}
.stage{container-type:size;display:grid;place-items:center;overflow:hidden;
  background:repeating-linear-gradient(135deg,#0b0e10 0px 6px,#0e1114 6px 7px)}
#frame{position:relative;width:min(100cqw,calc(100cqh * var(--aspect)));aspect-ratio:var(--aspect);overflow:hidden}
#frame img,#range{position:absolute;inset:0;width:100%;height:100%;margin:0}
#frame img{pointer-events:none;user-select:none}
[data-mode=split] #before{clip-path:inset(0 calc(100% - var(--split)) 0 0)}
[data-mode=after] #before,[data-mode=before] #after,#frame:not([data-mode=split]) .split{display:none}
#range{opacity:0;cursor:ew-resize;z-index:2;touch-action:pan-y;appearance:none}
#range::-webkit-slider-thumb{appearance:none;width:1px;height:100%}
#range::-moz-range-thumb{width:1px;height:100%;border:0}
.bar{position:absolute;top:0;height:100%;left:var(--split);transform:translateX(-50%);width:2px;
  color:white;background:currentColor;box-shadow:0 0 4px #000a}
.bar:after{content:"‹  ›";white-space:pre;position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);
  width:38px;height:38px;line-height:34px;font-size:22px;text-align:center;border-radius:50%;border:2px solid;background:#111b}
#range:focus-visible+.bar{color:var(--accent)}
#frame:has(#range:focus-visible){outline:2px solid var(--accent);outline-offset:-2px}
footer{padding:12px 20px;justify-content:space-between;flex-wrap:wrap}
footer a{white-space:nowrap;text-decoration:underline;text-underline-offset:4px;color:#ecf1f5}
footer a:hover{color:var(--accent)}
.expanded header,.expanded aside,.expanded footer{display:none}
.expanded{grid-template-rows:1fr}
.expanded main{grid-template-columns:minmax(0,1fr)}
@media(max-width:1040px){.controls{gap:7px;padding:10px}.hint{display:none}#count{display:none}main{grid-template-columns:206px minmax(0,1fr)}}
@media(max-width:820px){
  header{padding:9px 12px}small,.caption{display:none}
  main{grid-template-rows:minmax(0,1fr) auto;grid-template-columns:minmax(0,1fr)}
  aside{grid-row:2;border-top:1px solid var(--line);border-right:none}
  nav{display:flex;gap:6px;padding:6px}
  nav button{width:auto;flex-shrink:0;margin:0;padding:5px 8px}
  footer{padding:10px}#count{display:inline}
}
@media(max-width:620px){
  .controls .row{width:100%}h1{margin-right:auto}#modes{margin-left:0;margin-right:auto}
  header strong{font-size:14px}.group button,#expand{padding:4px 9px}
}
@media(max-height:510px){header,.controls{padding:5px}aside,footer{display:none}main{grid-template:1fr / minmax(0,1fr)}}
</style></head>
<body>
<header>
<svg viewBox="0 0 28 28" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
  <path d="M14 2 26 8.5v11L14 26 2 19.5v-11Z M2 8.5 14 15l12-6.5 M14 15v11 M8 5.25l12 6.5"/></svg>
<strong>Industrial assets</strong><small>Open Industry Project</small>
<div class="group" role="group" aria-label="Renderer" id="engines"></div>
</header>
<main>
<aside><div class="caption">Camera views</div><nav id="views" aria-label="Camera views"></nav></aside>
<section aria-label="Image comparison">
<div class="controls">
  <div class="row">
    <button id="previous" aria-label="Previous camera" title="Previous camera [">‹</button>
    <button id="next" aria-label="Next camera" title="Next camera ]">›</button>
    <span class="meta" id="count"></span>
    <h1 id="title" aria-live="polite"></h1>
  </div>
  <div id="modes" class="group" role="group" aria-label="Display mode">
    <button value="before" title="Before (B)">Before</button>
    <button value="split" title="Split (S)">Split</button>
    <button value="after" title="After (A)">After</button>
  </div>
  <button id="expand" title="Toggle full view (F)" aria-pressed="false">Full view</button>
</div>
<div class="stage"><div id="frame">
  <img id="after" alt=""><img id="before" alt="">
  <input id="range" class="split" type="range" min="0" max="100" value="50" aria-label="Before on left, after on right" aria-describedby="hint">
  <div class="split bar"></div>
</div></div>
<footer>
  <a id="beforeFile" target="_blank" rel="noopener">Before PNG ↗</a>
  <span class="hint" id="hint">Drag the divider or use ← → &nbsp; · &nbsp; Change camera with [ ]</span>
  <span id="size" class="meta"></span>
  <a id="afterFile" target="_blank" rel="noopener">After PNG ↗</a>
</footer>
</section>
</main>
<script>(${gallery.toString()})(${JSON.stringify(engines)})</script>
</body></html>`

writeFileSync(join(root, 'index.html'), html + '\n')
console.log(join(root, 'index.html'), engines.map(e => e.dir + ' ' + e.shots.length + ' pairs').join(', '))

// A small preview for the design notes. Use identical framing on both sides.
async function sheet(rows, file) {
  const width = 640, height = 352, gap = 4
  const tiles = []
  for (const [i, name] of rows.entries()) for (const [j, side] of ['before', 'after'].entries()) {
    const input = await sharp(join(root, 'WebGPU', side, name + '.png')).resize(width, height).png().toBuffer()
    tiles.push({ input, left: j * (width + gap), top: i * (height + gap) })
  }
  await sharp({ create: { width: width * 2 + gap, height: rows.length * (height + gap) - gap,
    channels: 3, background: '#20252a' } }).composite(tiles).webp({ quality: 92 }).toFile(file)
}
if (process.argv.includes('--sheet')) {
  await sheet(['elbow', 'cases', 'truck'], 'docs/industrial-fidelity.webp')
  await sheet(['bearing', 'underside', 'stand', 'transfer', 'raised', 'incline'], 'docs/conveyor-geometry.webp')
  await sheet(['forks', 'hoist', 'drive', 'film', 'rim'], 'docs/pallet-handling.webp')
}
