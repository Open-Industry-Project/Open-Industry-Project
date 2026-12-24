import { useEffect, useState } from 'react'
import type { IRenderView, RenderStats } from '../../render/api'
import type { SimulationRuntime } from '../../sim/protocol'
import { renderQuality } from '../../render/quality'
import { readBenchParams } from '../bench'
import type { EditorController } from '../controller'
import { openAffectedParts } from '../partMigration'
import { budgetShare, limitOf, rowMs, splitRows, useDrawRate, useRenderMeter, useStepMeter } from '../simLoad'
import { defineMessages, t } from '../../core/i18n'

const M = defineMessages('stats', {
  editorRate: 'editor {rate} Hz',
  render: 'render',
  gpu: 'gpu',
  sim: 'sim',
  engine: 'engine',
  engineNative: 'Native',
  engineWasm: 'WebAssembly',
  engineCompatibility: 'Compatibility',
  engineNativeHint: 'The simulation runs in the native Rust engine.',
  engineWasmHint: 'The Rust simulation engine runs in WebAssembly.',
  engineJavaScript: 'Placed JavaScript parts require compatibility mode.',
  engineController: 'An external controller module requires compatibility mode.',
  engineDiagnostics: 'The selected diagnostic settings use compatibility mode.',
  engineScene: 'This simulation needs features available in compatibility mode.',
  engineHandoff: 'A live change switched the simulation to compatibility mode.',
  cargo: 'cargo',
  limitedBy: 'limited by {what}',
  theSim: 'the sim',
  theMainThread: 'the main thread',
  theGpu: 'the GPU',
  gpuHint: 'Settings > Graphics > Quality: Reduced draws less',
  mainThreadHint: 'fewer parts in view, or Settings > Graphics > Quality: Reduced',
  simHint: 'a lower Physics rate (Scene inspector) or less cargo',
  contactsDropped: {
    one: 'physics dropped contacts on {count} step',
    other: 'physics dropped contacts on {count} steps',
  },
  contactsDroppedHint: 'more bodies touch than the engine has room for: cargo can fall through what it rests on',
})

/** a row label's width in the monospace column, so the values line up whatever the label's length */
const LABEL_WIDTH = 8

function RuntimeIndicator({ runtime }: { runtime: SimulationRuntime }) {
  const label = runtime.kind === 'native' ? M.engineNative : runtime.kind === 'wasm' ? M.engineWasm : M.engineCompatibility
  const hint = runtime.kind === 'compatibility' ? {
    javascript: M.engineJavaScript,
    diagnostics: M.engineDiagnostics,
    controller: M.engineController,
    scene: M.engineScene,
    handoff: M.engineHandoff,
  }[runtime.reason] : runtime.kind === 'native' ? M.engineNativeHint : M.engineWasmHint
  return (
    <div className="stats-overlay-engine" data-testid="stats-engine" data-engine={runtime.kind} title={t(hint)}>
      {t(M.engine).padEnd(LABEL_WIDTH)}
      {runtime.kind === 'compatibility' && runtime.reason === 'javascript'
        ? <button onClick={openAffectedParts}>{t(label)}</button>
        : <span>{t(label)}</span>}
    </div>
  )
}

/** the per-field render overrides that make the resolved config worth stating (see below) */
const CONFIG_OVERRIDES = ['gfx', 'dpr', 'msaa', 'overlaypass', 'nooverlaypass']

/**
 * Whether to print the resolved render config under the backend badge.
 *
 * The line answers "which arm am I in?", and that is only a question once something has moved off
 * the default. A plain desktop session with no overrides would just be restating the preset, so it
 * stays hidden there and the overlay keeps its summary. It appears when a per-field override
 * or `?gfx` is in play, on the mobile tier (a phone has no devtools to check against), and for a
 * `?bench` run, whose whole output has to be attributable to one arm.
 *
 * Resolved once, like every other URL flag here: none of its inputs change within a load.
 */
export function shouldShowConfigLine(search: string, tier: string): boolean {
  if (tier === 'mobile') return true
  if (readBenchParams(search).enabled) return true
  const params = new URLSearchParams(search)
  return CONFIG_OVERRIDES.some((k) => params.has(k))
}

/**
 * Whether to add the engineering lines (the editor and step rates and the draw count) under the summary:
 * `?stats=dev`, or a `?bench` run, whose pasted output is read by whoever is tuning the renderer. A user
 * turning the read-out on in Settings gets the summary only: those numbers need a budget in your head to mean
 * anything, and the summary does that sum for them.
 */
export function shouldShowStatDetails(search: string): boolean {
  if (readBenchParams(search).enabled) return true
  return new URLSearchParams(search).get('stats') === 'dev'
}

const SEARCH = typeof location === 'undefined' ? '' : location.search
const SHOW_CONFIG = shouldShowConfigLine(SEARCH, renderQuality.tier)
const SHOW_DETAILS = shouldShowStatDetails(SEARCH)

/** RenderStats plus the pre-view state, where the backend isn't known yet (badge hidden). */
type FrameRenderStats = Omit<RenderStats, 'backend'> & { backend: RenderStats['backend'] | null }

export interface FrameStats {
  /** EMA of render frame dt, seconds; 0 until first frame */
  dtEma: number
}

interface StatsOverlayProps {
  frameStats: { current: FrameStats }
  controller: EditorController | null
  view: IRenderView | null
  running: boolean
  /** the scene's sim step rate (its `simHz` in project.json) */
  simHz: number
  /** the requested sim speed (the speed button): at 8x the worker steps 8x as often, so a step's budget is an eighth */
  timeScale: number
}

const pct = (load: number): string => `${Math.round(load * 100)}%`
const busy = (load: number | null): string => (load === null ? '-' : pct(load))
/** a frame's ms, against the refresh interval (null only before there is a view) */
// i18n-ok: unit
const frameMs = (ms: number, refreshMs: number | null): string => (refreshMs === null ? `${ms.toFixed(1)} ms` : `${ms.toFixed(1)} / ${refreshMs.toFixed(1)} ms`)

export function StatsOverlay({ frameStats, controller, view, running, simHz, timeScale }: StatsOverlayProps) {
  const [, setTick] = useState(0)

  useEffect(() => {
    const id = setInterval(() => setTick((n) => n + 1), 250)
    return () => clearInterval(id)
  }, [])

  const renderStats: FrameRenderStats = view
    ? view.getStats()
    : { drawCalls: 0, drawPath: null, triangles: 0, cpuMs: 0, cpuTotalMs: 0, frames: 0, submittedFrames: 0, gpuMs: null, gpuTotalMs: null, gpuFrames: 0, refreshMs: null, missedFrames: 0, backend: null, matrixLiveParts: 0, textures: 0, geometries: 0 }
  const cargo = running && controller ? controller.boxCount : 0

  // The editor can retain a still image, and the native viewport can draw between editor ticks.
  const frame = useRenderMeter(view)
  const dt = frameStats.current.dtEma
  const tickHz = frame.tickHz ?? (dt > 0 ? 1 / dt : 0)
  const fps = useDrawRate(view)?.toFixed(0) ?? '-'
  // the frame budget: the display's refresh interval (frameMeter.ts RefreshEstimate), or the frame interval before there is a view
  const refreshMs = renderStats.refreshMs
  const frameBudgetMs = refreshMs ?? (tickHz > 0 ? 1000 / tickHz : null)
  const render = frame.load === null ? null : budgetShare(frame.msPerFrame, frameBudgetMs)
  const gpu = budgetShare(frame.gpuMsPerFrame, frameBudgetMs)
  const step = useStepMeter(controller, running)
  // the step's budget at the rate this run steps at (a rate edited mid-run applies on the next one) and the speed
  // asked for: the time a step must fit in to keep up. Without the speed, 8x would read `1.24 / 16.7 ms` beside 59%,
  // two numbers that disagree, because the real budget there is 2.1 ms.
  const runHz = running && controller ? (controller.sim.runHz ?? simHz) : simHz
  const stepBudgetMs = 1000 / (runHz * timeScale)
  // paused, the worker takes no steps: its last ms per step is kept, but it costs nothing
  const sim = !running || step.load === null ? null : step.load === 0 ? 0 : (budgetShare(step.msPerStep, stepBudgetMs) ?? step.load)
  // A slow editor callback rate says little about a separate native render thread.
  const browserHz = frame.idle || renderStats.presentedFrames !== undefined ? null : frame.tickHz
  const limit = limitOf({ render, gpu, sim }, browserHz, refreshMs)
  const limitedBy = limit === 'sim' ? t(M.theSim) : limit === 'render' ? t(M.theMainThread) : limit === 'gpu' ? t(M.theGpu) : null
  const limitHint = limit === 'sim' ? t(M.simHint) : limit === 'render' ? t(M.mainThreadHint) : limit === 'gpu' ? t(M.gpuHint) : null
  // where the worker's time went, always while running: a share that grows is visible before it limits anything
  const simSplit = sim !== null ? splitRows(step.split, step.msPerStep) : null
  // steps on which a contact table was full this run (SimWorld.physicsErrors): rare, and wrong when it happens
  const dropped = running && controller ? (controller.stepStats?.physicsErrors?.steps ?? 0) : 0

  return (
    <div className="stats-overlay" data-testid="stats-overlay">
      {renderStats.backend && <div className="stats-overlay-backend">{(renderStats.backend === 'Native' && window.__oipNative?.graphics) || renderStats.backend}</div>}
      {running && controller?.stepStats?.runtime && <RuntimeIndicator runtime={controller.stepStats.runtime} />}
      {/* The render config that actually took effect, shown only when it is not the plain default
          (shouldShowConfigLine). On a phone there are no devtools, so a mistyped or ignored
          ?gfx / ?dpr / ?msaa would otherwise hand you the same arm twice with nothing on screen to
          say so. */}
      {SHOW_CONFIG && renderStats.backend && (
        <div className="stats-overlay-note">
          {/* i18n-ok: render config switches as their URL flags spell them */}
          {renderQuality.tier} dpr{Math.min(window.devicePixelRatio, renderQuality.pixelRatioCap)} msaa
          {renderQuality.msaaSamples}{' '}
          {/* i18n-ok: render config switches as their URL flags spell them */}
          {renderQuality.singlePass || renderStats.backend === 'WebGL' ? '1-pass' : '2-pass'}
        </div>
      )}
      <div>
        {/* i18n-ok: metric abbreviation */}
        fps     {fps.padStart(5)}
      </div>
      {render !== null && (
        <div>
          {t(M.render).padEnd(LABEL_WIDTH)}
          {pct(render).padStart(5)}
          {frame.msPerFrame !== null && <span className="stats-overlay-note">  {frameMs(frame.msPerFrame, refreshMs)}</span>}
        </div>
      )}
      {/* the GPU's share and its ms per frame; "-" where the GPU isn't measured (WebGL, no timestamp queries) */}
      {render !== null && (
        <div data-testid="stats-gpu">
          {t(M.gpu).padEnd(LABEL_WIDTH)}
          {(gpu !== null ? pct(gpu) : '-').padStart(5)}
          {frame.gpuMsPerFrame !== null && <span className="stats-overlay-note">  {frameMs(frame.gpuMsPerFrame, refreshMs)}</span>}
        </div>
      )}
      {/* only while running: the worker only reports while stepping. ms per step against its budget at this run's rate */}
      {sim !== null && (
        <div>
          {t(M.sim).padEnd(LABEL_WIDTH)}
          {pct(sim).padStart(5)}
          {step.msPerStep !== null && (
            // i18n-ok: unit
            <span className="stats-overlay-note">  {step.msPerStep.toFixed(2)} / {stepBudgetMs.toFixed(stepBudgetMs < 10 ? 2 : 1)} ms</span>
          )}
        </div>
      )}
      {/* where that step time went, in its ms, indented under it: the rows add up to the sim line's ms */}
      {simSplit && (
        <div className="stats-overlay-note" data-testid="stats-sim-split">
          {simSplit.map((r) => (
            <div key={r.label}>
              {'  '}
              {r.label.padEnd(8)}
              {/* 9 = the decimal points sit under the sim line's ms (`sim      21%  1.77`), so the column adds up by eye */}
              {/* i18n-ok: unit */}
              {rowMs(r.ms).padStart(9)} ms
            </div>
          ))}
        </div>
      )}
      <div>
        {t(M.cargo).padEnd(LABEL_WIDTH)}
        {cargo.toFixed(0).padStart(5)}
      </div>
      {limitedBy && <div className="stats-overlay-warn">{t(M.limitedBy, { what: limitedBy })}</div>}
      {limitHint && <div className="stats-overlay-note">{limitHint}</div>}
      {dropped > 0 && (
        <>
          <div className="stats-overlay-warn" data-testid="stats-contacts-dropped">{t(M.contactsDropped, { count: dropped })}</div>
          <div className="stats-overlay-note">{t(M.contactsDroppedHint)}</div>
        </>
      )}
      {SHOW_DETAILS && (
        <div className="stats-overlay-details">
          {/* how busy each side is per real second, for profiling; the summary's percentages are against budgets */}
          {/* i18n-ok: metric labels */}
          <div>{`busy main ${busy(frame.load)} gpu ${busy(frame.gpuLoad)}${running && step.load !== null ? ` sim ${busy(step.load)}` : ''}`}</div>
          {/* the view's own loop: on the desktop it differs from fps, since the viewport draws on a thread of its own */}
          <div>{t(M.editorRate, { rate: tickHz.toFixed(0) })}</div>
          {/* i18n-ok: metric label and unit */}
          <div>rate {String(runHz).padStart(6)} Hz</div>
          {/* `rec` marks a frame that re-recorded the render bundles (or was held unbundled) - its draw
              tally is the whole list, where a replayed frame counts one per bundle execute. Without the
              marker the same scene reads ~26 or ~620 with nothing to say why (RenderStats.drawPath). */}
          <div>
            {/* i18n-ok: metric abbreviation */}
            draws {renderStats.drawCalls.toFixed(0).padStart(5)}
            {/* i18n-ok: metric abbreviation */}
            {renderStats.drawPath === 'record' && <span className="stats-overlay-note"> rec</span>}
          </div>
        </div>
      )}
    </div>
  )
}
