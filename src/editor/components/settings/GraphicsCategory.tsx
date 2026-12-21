import { useState } from 'react'
import type { ReactElement } from 'react'
import {
  activeRendererKind,
  ambientOcclusionPref,
  floorReflectionsPref,
  graphicsTierPref,
  rendererPref,
  setAmbientOcclusionPref,
  setFloorReflectionsPref,
  setGraphicsTierPref,
  setRendererPref,
  setShadowQualityPref,
  shadowQualityPref,
  type GraphicsTierPref,
  type RendererPref,
  type ShadowQuality,
} from '../../../render/quality'
import type { EditorState, EditorStore } from '../../store/store'
import { defineMessages, t, type MessageId } from '../../../core/i18n'
import { Group, hintOf, Row, SM, Switch } from './shared'

const M = defineMessages('settings', {
  tierAuto: 'Automatic',
  tierAutoHint: 'detected from the device',
  tierFull: 'Full',
  tierFullHint: 'higher pixel ratio, MSAA, separate shadow passes',
  tierReduced: 'Reduced',
  tierReducedHint: 'for a weak GPU or a machine that gets hot',
  shadowLow: 'Low',
  shadowMedium: 'Medium',
  shadowHigh: 'High',
  shadowVeryHigh: 'Very high',
  graphics: 'Graphics',
  perfReadout: 'Performance read-out',
  perfReadoutHint: 'fps, frame and physics ms, cargo count, draw calls',
  quality: 'Quality',
  shadowDetail: 'Shadow detail',
  shadowDetailHint: 'shadow-map resolution; lower costs less GPU memory',
  floorReflections: 'Floor reflections',
  floorReflectionsHint: 'Show reflections of the warehouse and equipment on the floor. Turn off to reduce GPU work.',
  ambientOcclusion: 'Ambient occlusion',
  ambientOcclusionHint: 'Add soft shadows where surfaces meet. Requires WebGPU and full quality.',
  renderer: 'Renderer',
  rendererAutoHint: 'Graphics are configured for this device.',
  rendererAutoHintRunning: 'Graphics are configured automatically and this window runs {renderer}.',
  rendererWebglHint: 'This device has a saved compatibility setting.',
  rendererWebglHintRunning: 'This device has a saved compatibility setting and this window runs {renderer}.',
  rendererAuto: 'Automatic',
  resetCompatibility: 'Use automatic graphics',
  reloadNote: 'Graphics settings take effect on the next load.',
})

const TIERS: { value: GraphicsTierPref; label: MessageId; hint: MessageId }[] = [
  { value: 'auto', label: M.tierAuto, hint: M.tierAutoHint },
  { value: 'desktop', label: M.tierFull, hint: M.tierFullHint },
  { value: 'mobile', label: M.tierReduced, hint: M.tierReducedHint },
]

const SHADOWS: { value: ShadowQuality; label: MessageId }[] = [
  { value: 'low', label: M.shadowLow },
  { value: 'medium', label: M.shadowMedium },
  { value: 'high', label: M.shadowHigh },
  { value: 'veryHigh', label: M.shadowVeryHigh },
]

/** The performance read-out, and the graphics choices that apply on the next load. */
export function GraphicsCategory({ store, state }: { store: EditorStore; state: EditorState }): ReactElement {
  // The graphics prefs are resolved once at module load (a live shadow-map resize destroys a texture that
  // recorded WebGPU bundles hold by handle; see quality.ts), so they are held as local state here and applied on the
  // next load. Saying so is the dialog's job.
  const [tier, setTier] = useState<GraphicsTierPref>(() => graphicsTierPref())
  const [shadow, setShadow] = useState<ShadowQuality>(() => shadowQualityPref())
  const [bootTier] = useState<GraphicsTierPref>(() => graphicsTierPref())
  const [bootShadow] = useState<ShadowQuality>(() => shadowQualityPref())
  const [renderer, setRenderer] = useState<RendererPref>(() => rendererPref())
  const [bootRenderer] = useState<RendererPref>(() => rendererPref())
  const [reflections, setReflections] = useState<boolean>(() => floorReflectionsPref())
  const [bootReflections] = useState<boolean>(() => floorReflectionsPref())
  const [occlusion, setOcclusion] = useState(ambientOcclusionPref)
  const [bootOcclusion] = useState(occlusion)
  const needsReload = tier !== bootTier || shadow !== bootShadow || renderer !== bootRenderer ||
    reflections !== bootReflections || occlusion !== bootOcclusion
  // what this window actually got, which 'Automatic' alone cannot say (a device with no WebGPU falls back)
  const runningName = activeRendererKind()
  const rendererHint =
    renderer === 'auto'
      ? runningName
        ? t(M.rendererAutoHintRunning, { renderer: runningName })
        : t(M.rendererAutoHint)
      : runningName
        ? t(M.rendererWebglHintRunning, { renderer: runningName })
        : t(M.rendererWebglHint)
  return (
    <Group title={t(M.graphics)}>
      {/* First, because this is the instrument you read while turning the knobs below it, and it is the one control
          here that applies live. Above them it stays clear of their "takes effect on the next load" note. */}
      <Row label={t(M.perfReadout)} hint={t(M.perfReadoutHint)}>
        <Switch checked={state.showStats} onChange={(on) => store.setShowStats(on)} />
      </Row>
      <Row label={t(M.quality)} hint={hintOf(TIERS.find((x) => x.value === tier)?.hint)}>
        <select
          className="setting-select"
          value={tier}
          onChange={(e) => {
            const v = e.target.value as GraphicsTierPref
            setTier(v)
            setGraphicsTierPref(v)
          }}
        >
          {TIERS.map((x) => (
            <option key={x.value} value={x.value}>
              {t(x.label)}
            </option>
          ))}
        </select>
      </Row>
      <Row label={t(M.shadowDetail)} hint={t(M.shadowDetailHint)}>
        <select
          className="setting-select"
          value={shadow}
          onChange={(e) => {
            const v = e.target.value as ShadowQuality
            setShadow(v)
            setShadowQualityPref(v)
          }}
        >
          {SHADOWS.map((s) => (
            <option key={s.value} value={s.value}>
              {t(s.label)}
            </option>
          ))}
        </select>
      </Row>
      <Row label={t(M.floorReflections)} hint={t(M.floorReflectionsHint)}>
        <Switch
          checked={reflections}
          onChange={(on) => {
            setReflections(on)
            setFloorReflectionsPref(on)
          }}
        />
      </Row>
      <Row label={t(M.ambientOcclusion)} hint={t(M.ambientOcclusionHint)}>
        <Switch
          checked={occlusion}
          onChange={(on) => {
            setOcclusion(on)
            setAmbientOcclusionPref(on)
          }}
        />
      </Row>
      <Row label={t(M.renderer)} hint={rendererHint}>
        {renderer === 'auto' ? (
          <span>{t(M.rendererAuto)}</span>
        ) : (
          <button
            type="button"
            className="settings-note-action"
            data-testid="reset-graphics-compatibility"
            onClick={() => {
              setRenderer('auto')
              setRendererPref('auto')
            }}
          >
            {t(M.resetCompatibility)}
          </button>
        )}
      </Row>
      {needsReload && (
        <div className="settings-note" role="status">
          {t(M.reloadNote)}
          <button type="button" className="settings-note-action" onClick={() => location.reload()}>
            {t(SM.reloadNow)}
          </button>
        </div>
      )}
    </Group>
  )
}
