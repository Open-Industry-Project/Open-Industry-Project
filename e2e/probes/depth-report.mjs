import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

// A narrow stripe can disappear without noticeably changing the frame total.
// Leave a gap between rows so the left and right edges never touch.
export function focusChange(view, a, b, width) {
  const stride = width + 1
  const changed = new Set()
  for (let i = 0; i < a.length; i += 3) {
    if (Math.abs(a[i] - b[i]) > 5 || Math.abs(a[i+1] - b[i+1]) > 5 || Math.abs(a[i+2] - b[i+2]) > 5) {
      const pixel = i / 3
      changed.add(pixel + Math.floor(pixel / width))
    }
  }
  const pixels = changed.size
  const neighbours = [-stride-1, -stride, -stride+1, -1, 1, stride-1, stride, stride+1]
  let largest = 0
  for (const start of changed) {
    const patch = [start]
    changed.delete(start)
    for (const p of patch) {
      for (const step of neighbours) if (changed.delete(p + step)) patch.push(p + step)
    }
    largest = Math.max(largest, patch.length)
  }
  return { view, pixels, largest, percent: 100 * pixels / (a.length / 3) }
}

// Crop in the browser so each close-up links to its full frame.
const crops = [
  ['agv', 'AGV hazard stripes and warning plate', 373, 245, 305, 337],
  ['agv-turned', 'AGV after eight seconds of Play', 269, 249, 308, 337],
  ['arm', 'Robot arm, elbow and shoulder labels', 477, 25, 303, 391],
  ['arm-turned', 'Robot after a 110 degree turn', 496, 285, 180, 273],
  ['ink', 'Aisle lettering above the robot', 525, 6, 70, 48],
  ['shoulder', 'Robot warning plate', 574, 289, 163, 133],
  ['loads', 'Wrapped pallets', 453, 218, 360, 183],
  ['rack', 'Stretch film in close-up', 456, 192, 387, 287],
  ['rail', 'Conveyor flange below a sensor', 245, 50, 292, 97],
]

export function depthReport(root, backend, width, captures) {
  const labels = ['before', 'rust'].filter(key => captures[key])
  const paired = labels.length === 2
  const html = [`<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>OIP depth precision on ${backend}</title>
<style>
:root { color-scheme: dark; background: #14181d; color: #e0e6ed; font: 16px/1.45 system-ui }
body { max-width: 1040px; margin: 2rem auto; padding: 0 1rem }
p { max-width: 80ch }
nav, header { display: flex; align-items: center; gap: 1rem; flex-wrap: wrap }
h1, h2, h3 { font-weight: 560 }
h2 { border-top: 1px solid #405066; padding-top: 1.3rem; margin-top: 3rem }
a { color: #95d7f7; text-decoration: none }
article { margin: 1.5rem 0 }
details { margin-top: 1rem; overflow-x: auto }
summary { cursor: pointer }
table { border-collapse: collapse; text-align: right }
th, td { padding: .45rem 1rem .45rem 0; border-bottom: 1px solid #405066 }
th:first-child { text-align: left }
section { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1rem }
figure { margin: 0 }
figure a[data-dir] { display: block; overflow: hidden; position: relative; margin: .7rem 0 }
img { position: absolute; height: auto }
strong { color: #9be5bc }
select { border: 1px solid #637383; background: #22313f; padding: .4rem; font: inherit }
@media(max-width:620px) { section { grid-template-columns: auto } }
</style>
<body><h1>Surface detail on ${backend}</h1>
<p>Moving the orbit target along a sightline changes the near plane while
keeping the camera still. The percentage is the largest fraction of color channels
changing by more than five levels in any measured patch for the subject.
Select a camera or open an image to see the full frame.${captures.rust.focus.some(f => f.time != null) ?
    ' The motion comparisons give the peak number of changed pixels in a full frame during the turn.' : ''}</p>
<script>
document.addEventListener('change', event => {
  const menu = event.target
  for (const link of menu.closest('article').querySelectorAll('figure a[data-dir]')) {
    link.href = link.dataset.dir + menu.value + link.dataset.suffix + '.png'
    link.firstElementChild.src = link.href
  }
})
</script>`]
  html.push('<nav>')
  for (const label of labels) html.push(`<a href="${label}/depth.json">${label === 'rust' ? 'Updated' : 'Original'} measurements</a>`)
  html.push('</nav>')
  const { agv, belt } = captures.rust
  if (agv) {
    html.push(`<details><summary>AGV replay after the turn</summary>
      <p>Compare the <a href="rust/agv-turned.png">live frame at 8 seconds</a>
      with the <a href="rust/agv-playback.png">recording after seeking back</a>.
      In the three decal regions, ${Math.max(...agv.plates.map(p => p.percent)).toFixed(3)}% of color channels
      changed by more than five levels in the worst case. Across the full frame, ${agv.seek.pixels}
      pixels changed by that amount. <a href="rust/agv.json">Full counts</a></p></details>`)
  }
  if (belt) {
    html.push(`<details><summary>Conveyor timing at 3 seconds</summary>
      <p>In the exposed fabric, ${belt.moving.toFixed(2)}% of color channels changed by more than five levels
      from <a href="rust/arm-turn-29.png">2.9 seconds</a> to <a href="rust/arm-turned.png">3 seconds</a>.
      The same region changed by ${belt.drift}% with <a href="rust/arm-stepped.png">a frame during acceleration</a>
      and ${belt.replay}% when <a href="rust/arm-playback.png">seeking back in a recording</a>.</p>
      <p>Across the whole image the additional frame changed ${belt.steps.pixels} pixels.
      Playback changed ${belt.seek.pixels} pixels. <a href="rust/belt.json">Full counts</a></p>
      ${belt.plates ? `<p>In the shoulder, upper arm and elbow regions, at most
      ${Math.max(...belt.plates.map(p => p.percent)).toFixed(3)}% of color channels changed by
      more than five levels after seeking.</p>` : ''}</details>`)
  }
  const totals = labels.map(label => captures[label].focus.reduce((sum, r) => sum + r.pixels, 0).toLocaleString('en-US'))
  const names = labels.map(label => label === 'rust' ? 'Updated' : 'Original')
  html.push(`<details><summary>Changed pixels across ${captures.rust.focus.length} perspective views
    <strong>${totals.join(' &rarr; ')}</strong></summary>
    <p>Each pixel counts once if any color channel changes by more than five levels
    between normal and close focus. The largest patch counts changed pixels
    that touch along an edge or corner. In orthographic views we move the camera,
    which can clip foreground equipment. We check those views in selected regions only.</p>
    <table><thead><tr><th>View</th>${labels.map((label, i) =>
      `<th><a href="${label}/focus.json">${names[i]}</a></th><th>Largest patch</th>`).join('')}</tr></thead><tbody>`)
  for (const { view } of captures.rust.focus) {
    html.push(`<tr><th scope="row">${view}</th>`)
    for (const label of labels) {
      const { pixels, largest } = captures[label].focus.find(f => f.view === view)
      html.push(`<td><a href="${label}/${view}-near.png">${pixels.toLocaleString('en-US')}</a></td><td>${largest.toLocaleString('en-US')}</td>`)
    }
    html.push('</tr>')
  }
  html.push('</tbody></table></details>')
  function comparison([key, title, x, y, w, h], frames, worst) {
    const options = frames.flatMap(([name, view]) => {
      return paired ? [[name + '-near', view + ' / close focus'], [name, view + ' / normal focus']] : [[name, view]]
    })
    html.push(`<article id="${key}"><header><h3>${title}</h3><strong>${worst.join(' &rarr; ')}</strong>`)
    if (options.length > 1) {
      html.push(`<select aria-label="${title}">${options.map(([value, text]) => `<option value="${value}">${text}</option>`).join('')}</select>`)
    }
    html.push('</header><section>')
    const captions = paired ? names : ['Normal focus', 'Close focus']
    for (const [i, caption] of captions.entries()) {
      const label = paired ? labels[i] : 'rust'
      const dir = label + '/'
      const suffix = !paired && i ? '-near' : ''
      const path = dir + options[0][0] + suffix + '.png'
      const crop = `width:${100*width/w}%; left:${-100*x/w}%; top:${-100*y/h}%`
      html.push(`<figure><figcaption>${caption}</figcaption>
        <a href="${path}" data-dir="${dir}" data-suffix="${suffix}" style="aspect-ratio:${w}/${h}">
        <img src="${path}" alt="${title} / ${caption}" style="${crop}"></a>`)
      if (captures[label].metrics.some(m => m.view === key + '-ortho')) {
        const path = dir + key + '-ortho'
        if (paired) html.push(`<nav><a href="${path}.png">Orthographic</a><a href="${path}-shift.png">Shifted eye</a></nav>`)
        else html.push(`<a href="${path}${i ? '-shift' : ''}.png">${i ? 'Shifted eye' : 'Orthographic'}</a>`)
      }
      html.push('</figure>')
    }
    html.push('</section></article>')
  }
  for (const crop of crops) {
    const [key, title] = crop
    const source = key === 'ink' ? 'arm' : key
    const views = source.endsWith('-turned') ? [source] : [0, 1, 2].map(i => source + '-' + i)
    const samples = labels.map(label => captures[label].metrics.filter(m =>
      views.includes(m.view) && (key === 'ink') === (m.subject === 'aisle lettering')))
    if (samples.every(group => !group.length)) continue
    if (samples.some(group => !group.length)) throw Error('Missing depth measurement for ' + title)
    const worst = samples.map(group => Math.max(...group.map(m => m.percent)).toFixed(2) + '%')
    comparison(crop, views.map((name, i) => [name, 'View ' + (i + 1)]), worst)
  }
  for (const crop of [
    ['agv-turn', 'AGV in motion', 216, 232, 473, 414],
    ['arm-turn', 'Robot in motion', 341, 100, 483, 478],
  ]) {
    const samples = labels.map(label => captures[label].focus.filter(f => f.view.startsWith(crop[0] + '-')))
    if (samples.every(group => !group.length)) continue
    if (paired && (samples[0].length !== samples[1].length || samples[0].some((v, i) => {
      const other = samples[1][i]
      return v.time !== other.time || Math.abs(v.angle - other.angle) > .0001
    }))) throw Error('Mismatched headings for ' + crop[1])
    const frames = samples[0].map(f => [f.view, f.time.toFixed(1) + ' s / ' + Math.round(f.angle * 180 / Math.PI) + '°'])
    const worst = samples.map(group => {
      const peak = Math.max(...group.map(f => f.pixels))
      return peak.toLocaleString('en-US') + (peak === 1 ? ' pixel' : ' pixels')
    })
    comparison(crop, frames, worst)
  }
  writeFileSync(join(root, 'index.html'), html.join('\n') + '</body></html>\n')
}
