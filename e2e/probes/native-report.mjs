// Open the report beside its PNGs on disk, without a running test server.
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'

const scenes = [['palletizer', 'Palletizer'], ['dense', '400 conveyors'], ['factory', '1,000 parts']]
const number = (value, places = 1) => Number.isFinite(value) ? value.toFixed(places) : '—'
const text = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;')

export function nativeReport(output, web, native, comparison) {
  function presentation() {
    const samples = [...scenes.map(([id, label]) => [label + ' orbit', native[id].orbit.rust]),
      ['Palletizer Play', native.palletizer.play?.rust]].filter(([, t]) => t)
    if (!samples.length) return ''
    const rows = samples.map(([label, t]) => `<tr><th>${label}</th>
      <td>${t.frames}</td><td>${number(t.hz, 2)}</td>
      <td>${number(t.interval?.p95, 2)}</td><td>${number(t.interval?.p99, 2)}</td>
      <td>${number(t.acquire?.p95, 2)}</td><td>${number(t.present?.p95, 2)}</td>
      <td>${number(t.publicationToPresent?.mean, 2)}</td><td>${number(t.visualDelay?.mean, 2)}</td>
      <td>${t.skipped}</td><td>${t.repeated}</td><td>${t.stale}</td><td>${number(t.visualRegressions, 0)}</td></tr>`).join('')
    return `<section><h2>Native presentation</h2>
      <p>Rust times every present return, including independent draws. Intervals, swapchain acquisition,
      present calls, mean sample age and mean interpolation delay are in milliseconds.
      Repeated sample IDs can produce different interpolated poses. Source ID counts restart at each stream change.
      Reversals count decreases in interpolated simulation time across consecutive presents.</p>
      <div style="overflow-x:auto"><table><thead><tr><th>Scene</th><th>Frames</th><th>Hz</th>
      <th>p95</th><th>p99</th><th>Acquire p95</th><th>Present p95</th><th>Age</th><th>Delay</th>
      <th>Skipped</th><th>Repeated</th><th>Stale</th><th>Reversals</th></tr></thead><tbody>${rows}</tbody></table></div></section>`
  }

  function simulation() {
    const run = web.simulation
    const totals = key => native.simulation.intervals.reduce((sum, interval) => sum + interval[key], 0)
    const bodies = totals('nativePlcBodies')
    const execution = Number.isFinite(bodies) && bodies > 0
      ? `The native host executed ${bodies} program scans in Wasmtime.` : ''
    const tasks = Number.isFinite(totals('nativePlcScans')) ? `
      <p>Rust scheduled ${totals('nativePlcScans')} PLC scans on desktop. It handled ${totals('nativePlcInputs')}
      input batches and ${totals('nativePlcOutputs')} output batches. ${execution} Both hosts executed the same compiled
      WebAssembly program.</p>` : ''
    const compilation = native.simulation.nativeSceneCompiled
      ? '<p>Rust bound the live simulation scene without starting the script compiler.</p>' : ''
    const motion = native.autonomousMotion, play = native.palletizer.play
    const independent = motion && Number.isFinite(play.direct) ? `
      <h3>Independent presentation</h3>
      <p>During ordinary Play, Rust presented ${play.autonomous} of ${play.drawn} frames without a draw request from the page.
      Of these, ${play.direct} came from steady motion. The rest covered gaps in editor updates.</p>
      <p>The separate stall test blocked the editor for 400 ms at a time during robot motion.
      The render thread presented ${motion.stalls.map(sample => sample.frames).join(', ')} frames during the live test
      and ${motion.paused.frames} during the paused test.</p>` : ''
    const rows = (host, intervals) => intervals.map(t => `<tr><th>${host} · ${t.from}–${t.until} s</th>
      <td>${t.steps}</td><td>${number(t.wallMs, 0)}</td><td>${number(t.workerMsPerStep, 3)}</td>
      <td>${number(t.plcMsPerStep, 3)}</td><td>${number(t.nativeSteps, 0)}</td>
      <td>${number(t.nativePhysicsMs / t.nativeSteps, 3)}</td><td>${number(t.nativePublications, 0)}</td></tr>`).join('')
    return `<section id="simulation"><h2>Palletizer simulation</h2>
      <p>World and PLC hashes matched at every simulated second across ${run.end} steps at ${run.hz} Hz.
      The final world hash was ${run.finalWorld}.</p>
      ${compilation}${tasks}
      <p>The renderer accepted ${native.simulation.sharedDraws} updates using shared poses.
      At 30 simulated seconds, the mean absolute RGB difference between the
      <a href="browser-running.png">browser</a> and <a href="native-running.png">native</a> views
      was ${number(comparison.running.mean, 6)} / 255.</p>
      ${independent}
      <h3>Fixed steps</h3>
      <p>Both editors advanced a paused run to the same times with recording on.
      The first second includes Play setup in wall time. Worker time excludes the separately timed PLC.
      Native physics time is included in worker time. All times are in milliseconds.</p>
      <div style="overflow-x:auto"><table><thead><tr><th>Simulated interval</th><th>Steps</th><th>Wall</th>
        <th>Worker/step</th><th>PLC/step</th><th>Native steps</th><th>Physics/native step</th><th>Native publications</th>
      </tr></thead><tbody>${rows('Browser', run.intervals)}${rows('Native', native.simulation.intervals)}</tbody></table></div>
    </section>`
  }
  function scene([id, label]) {
    const w = web[id], n = native[id]
    const row = (name, a, b, digits) =>
      `<tr><th>${name}</th><td>${number(a, digits)}</td><td>${number(b, digits)}</td></tr>`
    const load = id === 'palletizer' ? row('Process launch to ready · ms', web.startupMs, native.startupMs, 0)
      + row('Navigation to ready · ms', web.sceneMs, native.sceneMs, 0)
      : row('Scene switch · ms', w.loadMs, n.loadMs, 0)
    const play = w.play ? row('Play · draws/s', w.play.drawnHz, n.play.drawnHz)
      + row('System CPU during Play · %', w.play.cpuBusy, n.play.cpuBusy, 0)
      + row('Play · GPU ms', w.play.gpuMs, n.play.gpuMs, 2)
      + row('Play · GPU samples', w.play.gpuFrames, n.play.gpuFrames, 0)
      + row('Private memory at 30 s · MiB', web.simulation.memoryAt30s?.privateBytes/1048576, native.simulation.memoryAt30s?.privateBytes/1048576, 0)
      + row('Simulation seconds/s', w.play.simRate, n.play.simRate, 2) : ''
    const diff = comparison[id]
    return `<section id="${id}"><h2>${label}</h2>
      <p>${w.width} × ${w.height} · ${w.instances.toLocaleString('en-US')} instances · ${w.textures} textures</p>
      <div class="pair">
        <figure>
          <div class="split">
            <img alt="Native ${label}" src="native-${id}.png">
            <img alt="Browser ${label}" src="browser-${id}.png">
            <i></i>
            <input aria-label="Compare ${label} screenshots" type="range" value="50" min="0" max="100"
              oninput="this.parentElement.style.setProperty('--cut', this.value + '%')">
          </div>
          <figcaption><a href="browser-${id}.png">Browser PNG</a><span>Drag to compare</span><a href="native-${id}.png">Native PNG</a></figcaption>
          <p>Mean absolute RGB difference ${number(diff.mean, 6)} / 255.
          ${number(100*diff.fractionOver10, 3)}% of channels differ by more than 10.</p>
        </figure>
        <table><thead><tr><th>Measure</th><th>Browser</th><th>Native</th></tr></thead><tbody>
          ${load}
          ${row('Orbit · draws/s', w.orbit.drawnHz, n.orbit.drawnHz)}
          ${row('System CPU during orbit · %', w.orbit.cpuBusy, n.orbit.cpuBusy, 0)}
          ${row('Orbits over CPU limit', w.orbit.busySamples?.length ?? 0, n.orbit.busySamples?.length ?? 0, 0)}
          ${row('Editor CPU · ms/tick', w.orbit.editorCpuMs, n.orbit.editorCpuMs, 2)}
          ${row('Rust thread · ms/draw', null, n.orbit.nativeCpuMs, 2)}
          ${row('GPU · ms/draw', w.orbit.gpuMs, n.orbit.gpuMs, 2)}
          ${row('Editor tick p95 · ms', w.orbit.tickMs.p95, n.orbit.tickMs.p95)}
          ${row('Present interval p95 · ms', null, n.orbit.rust?.interval?.p95 ?? n.orbit.presentMs?.p95)}
          ${row('Pick p50 · ms', w.pickMs.p50, n.pickMs.p50, 3)}
          ${n.picks?.ordered == null ? '' : row('Queued with edits or draws', undefined, n.picks.ordered, 0)}
          ${row('Pick p95 · ms', w.pickMs.p95, n.pickMs.p95, 3)}
          ${row('Selection to next tick p50 · ms', w.nextFrameMs.p50, n.nextFrameMs.p50)}
          ${row('Private memory · MiB', w.memory?.privateBytes/1048576, n.memory?.privateBytes/1048576, 0)}
          ${row('Decoded texture data released · MiB', w.releasedMipBytes/1048576, n.releasedMipBytes/1048576, 1)}
          ${row('Working sets · MiB', w.memory?.workingSetBytes/1048576, n.memory?.workingSetBytes/1048576, 0)}
          ${play}
        </tbody></table>
      </div>
    </section>`
  }
  writeFileSync(join(output, 'index.html'), `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Open Industry Project | Native viewport comparison</title>
<style>
*{box-sizing:border-box}body{margin:0 auto;padding:32px;max-width:1540px;color:#e7edf5;background:#12171d;font:16px/1.5 system-ui,sans-serif}
a{color:#83caff;text-decoration-thickness:1px;text-underline-offset:4px}nav{display:flex;flex-wrap:wrap;gap:20px}
h1,h2{line-height:1.2;letter-spacing:-.035em;margin:14px 0 8px}h1{font-size:clamp(30px,4vw,50px)}p{margin:6px 0 18px;color:#b6c2d0;max-width:90ch}
section{border-top:1px solid #394554;margin-top:30px;padding:10px 0 14px}.pair{display:grid;grid-template-columns:1.7fr 1fr;gap:30px;align-items:start}
figure{margin:0}.split{position:relative;--cut:50%;overflow:hidden;border-radius:4px}
img{display:block;width:100%}img+img{position:absolute;inset:0;clip-path:inset(0 calc(100% - var(--cut)) 0 0)}
i{position:absolute;top:0;bottom:0;left:var(--cut);border-left:2px solid white;box-shadow:0 0 3px black}
input{position:absolute;inset:0;width:100%;height:100%;opacity:0;cursor:ew-resize;margin:0}
.split:focus-within{outline:2px solid #83caff}figcaption{display:flex;justify-content:space-between;margin:8px 0;font-size:14px}
table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums;font-size:14px}td,th{padding:7px 4px;text-align:right;border-bottom:1px solid #35414f}th:first-child{text-align:left}tbody th{font-weight:400;color:#c1cdd9}td:last-child{color:#7addc4}
@media(max-width:980px){.pair{display:block}body{padding:16px}}
</style></head><body>
<nav>Open Industry Project ${scenes.map(([id,label]) => `<a href="#${id}">${label}</a>`).join('')}<a href="#simulation">Simulation</a></nav>
<h1>WebGPU and native DirectX 12</h1>
<p>Browser ${text(web.browser)} · Chromium ${text(native.browser)} in the desktop app · ${text(native.device)}</p>
${web.gpuLease && native.gpuLease ? '' : '<p><strong>Timing caveat</strong> · Exclusive GPU use was unconfirmed. Other jobs may have affected the comparison.</p>'}
<p>Desktop preset · 4× MSAA · 2,048 px shadows · floor reflections on · ambient occlusion off.
Each orbit follows 32 warm-up ticks. The startup measurements include the automation connection and the browser's device check.</p>
<p>The browser records rendering on the editor thread. The desktop records it on a dedicated Rust thread.
The browser counts submissions and the native host counts returns from present. Neither measures display scanout.
The native editor samples GPU timings on requests and can miss independent draws during Play.
Memory includes child processes. Working sets may count shared pages more than once.
A dash indicates an unavailable or inapplicable measurement.</p>
${presentation()}
${scenes.map(scene).join('')}
${simulation()}
<p><a href="browser.json">Browser data</a> · <a href="native.json">Native data</a> · <a href="parity.json">Pixel comparison</a></p>
</body></html>\n`)
}
