import { useCallback, useEffect, useId, useImperativeHandle, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import { runCommand } from '../commands'
import { defineMessages, t, type MessageId } from '../../core/i18n'
import type { EditorController } from '../controller'
import { PLAYBACK_SPEEDS, recordingSaveError } from '../controller/recording'
import { keymapRev, subscribeKeymap } from '../../core/keymap'
import { keyHint, withKey } from '../keyHint'
import { interventionLabel, replayCutLabel } from '../interventionLabel'
import { PauseIcon, PlayIcon, StepIcon } from './toolbarIcons'
import { ReplayInspector } from './ReplayInspector'
import './recording.css'

const M = defineMessages('timeline', {
  breakpoint: 'Breakpoint at {time} s',
  logpoint: 'Logpoint at {time} s',
  settings: 'Recording settings', enable: 'Automatically record simulations', record: 'Record', rec: 'REC', off: 'Recording off',
  tooltip: 'Automatically record simulations for playback and inspection.',
  overview: 'Recording captures motion, events and selected Watch values so you can review what happened.',
  guide: 'How it works',
  start: 'With automatic recording on, press Play to start recording.',
  review: 'Select Replay to open the timeline. During a run, find Replay in Recording settings.',
  inspect: 'Drag the timeline to inspect an earlier moment.',
  clear: 'Starting a new simulation clears the previous recording.',
  timeline: 'Recording time', previous: 'Previous sample', next: 'Next sample', play: 'Play recording',
  pause: 'Pause recording playback', speed: 'Playback speed', resume: 'Resume from here',
  resumeHint: 'Take the simulation back to this step and remove the later recording. It stays paused until you press Play.',
  live: 'Return to live', liveLabel: 'Live', returnHint: 'Return to the live frame. The simulation stays paused.', offset: '−{time} s',
  reviewing: 'Replay', gap: 'Recording gap', failure: 'Recording stopped. The recorder failed or a snapshot exceeded the memory budget.',
  memory: '{used} of {limit} MiB', storage: 'Storage', duration: 'History',
  limit: 'Up to 10 minutes of history. Older samples expire as storage fills.',
  signals: 'Watch selection', chosen: '{count} of 64', rate: 'Sample rate', hz: '{rate} Hz',
  clip: 'Save recording', from: 'From (s)', to: 'To (s)', save: 'Save clip', cancel: 'Cancel', empty: 'No samples in this interval.',
  format: 'Downloads run.oiprec with recorded motion, signals and events for the command-line reader.',
  replay: 'Include replay data',
  replayHint: 'Adds the project, its part code and its PLC program to the file, so the run can be replayed exactly. Share it only where the program may go.',
  sampled: 'The first 64 Watch entries are selected when recording starts. Sampling can miss short pulses.',
  hint: 'Scrubbing pauses the simulation', close: 'Close timeline', marker: '{time} s · {message}',
  behind: 'Replay · {time} s behind live', stopped: 'Replay · {time} s before end',
  small: '{used} KiB of {limit} MiB',
  seconds: '{time} s',
})

type Props = { controller: EditorController }

export function ReplayIcon() {
  return <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M2 2v4h4M2 6a6 6 0 1 1 .5 5M8 5v3l2 1.5" />
  </svg>
}

function RecordingDetails({ controller, startClip }: Props & { startClip: boolean }) {
  const r = controller.recording
  useSyncExternalStore(r.subscribe, r.snapshot)
  const h = r.history
  const [clip, setClip] = useState(() => startClip ? { from: h.start, to: h.end } : null)
  const [empty, setEmpty] = useState(false)
  const [replay, setReplay] = useState(false)
  const [refused, setRefused] = useState<MessageId>()
  const duration = h.end - h.start
  const save = async (from?: number, to?: number): Promise<'saved' | 'empty' | 'refused'> => {
    setRefused(undefined)
    try {
      return (await r.save(from, to, replay)) > 0 ? 'saved' : 'empty'
    } catch (err) {
      setRefused(recordingSaveError(err))
      return 'refused'
    }
  }
  const saveClip = async (range: { from: number; to: number }) => {
    const result = await save(range.from, range.to)
    setEmpty(result === 'empty')
    if (result === 'saved') setClip(null)
  }
  return <>
    <strong>{t(M.settings)}</strong>
    <p>{t(M.overview)}</p>
    <label><input type="checkbox" checked={r.enabled} onChange={() => runCommand('recording.toggle')} /> {t(M.enable)}</label>
    {r.failed && <div className="rec-error" role="alert">{t(M.failure)}</div>}
    <section className="rec-guide">
      <strong>{t(M.guide)}</strong>
      <ol>
        <li>{t(M.start)}</li>
        <li>{t(M.review)}</li>
        <li>{t(M.inspect)}</li>
      </ol>
      <p>{t(M.clear)}</p>
    </section>
    <dl>
      <dt>{t(M.duration)}</dt><dd>{t(M.seconds, { time: duration.toFixed(3) })}</dd>
      <dt>{t(M.storage)}</dt><dd>{t(h.bytes && h.bytes < 104858 ? M.small : M.memory, { used: h.bytes && h.bytes < 104858 ? Math.ceil(h.bytes / 1024) : (h.bytes / 1048576).toFixed(1), limit: h.budget / 1048576 })}</dd>
      <dt>{t(M.signals)}</dt><dd>{t(M.chosen, { count: r.info().watch.length })}</dd>
      <dt>{t(M.rate)}</dt><dd>{t(M.hz, { rate: (duration ? (h.count - 1) / duration : 0).toFixed(1) })}</dd>
    </dl>
    <progress value={h.bytes} max={h.budget} aria-label={t(M.storage)} />
    <p>{t(M.limit)}</p>
    <p>{t(M.sampled)}</p>
    {!!h.count && <>
      <p>{t(M.format)}</p>
      <label title={t(M.replayHint)}><input type="checkbox" checked={replay} onChange={e => { setReplay(e.target.checked); setRefused(undefined) }} /> {t(M.replay)}</label>
      {replay && <p>{t(M.replayHint)}</p>}
      {refused && <span role="alert">{t(refused)}</span>}
      {!clip ? <div className="rec-actions">
        <button onClick={() => void save()}>{t(M.clip)}</button>
        <button onClick={() => { setEmpty(false); setClip({ from: h.start, to: h.end }) }}>{t(M.save)}</button>
      </div> : <form onSubmit={e => {
        e.preventDefault()
        void saveClip(clip)
      }}>
        {(['from', 'to'] as const).map(k => <label key={k}>{t(M[k])}
          <input type="number" autoFocus={startClip && k === 'from'} required min={h.start} max={h.end} step="any" defaultValue={clip[k]}
            onChange={e => setClip({ ...clip, [k]: e.target.valueAsNumber })} />
        </label>)}
        <div className="rec-actions">
          <button type="submit">{t(M.save)}</button>
          <button type="button" onClick={() => setClip(null)}>{t(M.cancel)}</button>
        </div>
        {empty && <span role="alert">{t(M.empty)}</span>}
      </form>}
    </>}
  </>
}

export function RecordingControls({ controller, clipPicker }: Props & { clipPicker: React.Ref<() => void> }) {
  const r = controller.recording
  const id = useId()
  const [open, setOpen] = useState(false)
  const details = useRef<HTMLDivElement>(null)
  const [startClip, setStartClip] = useState(false)
  useImperativeHandle(clipPicker, () => () => {
    setStartClip(true)
    details.current?.showPopover()
  }, [])
  useSyncExternalStore(subscribeKeymap, keymapRev)
  useSyncExternalStore(r.subscribe, () => [r.enabled, r.expanded, r.failed, !!r.history.count, !!r.preview].join())
  const { running, paused } = controller.store.getState()
  const available = !!r.history.count
  const live = running && !paused
  const active = live && r.enabled && !r.failed
  const replay = available && !live
  const label = t(!r.enabled ? M.off : active ? M.rec : M.record)
  const timelineTitle = t(r.expanded ? M.close : M.reviewing)
  return <div className="rec-controls segmented">
    {replay && <button className="rec-toggle" aria-label={t(M.reviewing)} title={withKey(timelineTitle, 'replay.toggle')}
      aria-expanded={r.expanded} onClick={() => runCommand('replay.toggle')}>
      <ReplayIcon /><span>{t(M.reviewing)}</span>
    </button>}
    <button className="rec-settings" popoverTarget={id} aria-label={t(M.settings)} aria-description={r.failed ? t(M.failure) : label} title={t(r.failed ? M.failure : M.tooltip)}
      data-active={active} data-enabled={r.enabled} data-error={r.failed}>
      {!replay && <><i /><span>{label}</span></>}
      {r.failed && <b role="alert">!</b>}
      <svg width="10" height="6" viewBox="0 0 10 6" aria-hidden="true"><path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>
    </button>
    <div ref={details} popover="auto" role="dialog" aria-label={t(M.settings)} id={id} className="rec-details"
      onToggle={e => {
        const visible = e.currentTarget.matches(':popover-open')
        setOpen(visible)
        if (!visible) setStartClip(false)
      }}>
      {open && live && available && <button className="rec-actions" popoverTarget={id} popoverTargetAction="hide"
        title={withKey(timelineTitle, 'replay.toggle')} onClick={() => runCommand('replay.toggle')}>
        <ReplayIcon />{timelineTitle}
      </button>}
      {open && <RecordingDetails key={String(startClip)} controller={controller} startClip={startClip} />}
    </div>
  </div>
}

export function RecordingTimeline({ controller }: Props) {
  const r = controller.recording
  const visible = useSyncExternalStore(r.subscribe, () => r.timelineVisible)
  return visible ? <Track controller={controller} /> : null
}

function Track({ controller }: Props) {
  const r = controller.recording
  useSyncExternalStore(r.subscribe, r.snapshot)
  const log = controller.sim.flowFacts
  useSyncExternalStore(useCallback(fn => log.subscribe(fn), [log]), () => log.rev())
  const done = controller.sim.interventions
  useSyncExternalStore(useCallback(fn => done.subscribe(fn), [done]), () => done.rev())
  const h = r.history
  useSyncExternalStore(subscribeKeymap, keymapRev)
  const speed = r.speed
  const speedKeys = [keyHint('sim.slower'), keyHint('sim.faster')].filter(Boolean).join(' / ')
  const running = controller.store.getState().running
  const time = r.cursor
  const progress = h.end > h.start ? Math.min(1, (time - h.start) / (h.end - h.start)) : 0
  const { playing } = r
  const delay = Math.max(0, (running ? controller.lastFrame?.simTime ?? h.end : h.end) - time)
  const position = t(running ? M.behind : M.stopped, { time: delay.toFixed(3) })
  useEffect(() => {
    if (!playing) return
    let request = 0
    let last = performance.now()
    const tick = (now: number) => {
      if (!r.playing) return
      const elapsed = Math.max(0, now - last) * speed / 1000
      last = now
      if (r.review.branch) r.review.advance(elapsed)
      else {
        const next = Math.min(h.end, r.time + elapsed)
        r.seek(next, next < h.end)
      }
      if (r.playing) request = requestAnimationFrame(tick)
    }
    request = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(request)
  }, [r, h, speed, playing])

  const facts = log.shown()
  const start = h.start, end = h.end
  const markers = useMemo(() => {
    if (end <= start) return null
    const slots = new Map<number, (typeof facts)[number]>()
    for (const f of facts) {
      if (f.t >= start && f.t <= end) slots.set(Math.round((f.t - start) / (end - start) * 500), f)
    }
    return Array.from(slots, ([slot, f]) => {
      const label = t(M.marker, { time: f.t.toFixed(3), message: f.message })
      return <button key={slot} className="rec-marker" data-kind={f.kind} style={{ left: slot / 5 + '%' }}
        title={label} aria-label={label} onClick={() => r.seek(f.t)} />
    })
  }, [facts, start, end, r])
  const stops = new Map<number, { time: number; logOnly?: boolean }>()
  if (end > start) for (const marker of log.markers) {
    if (marker.time < start || marker.time > end) continue
    const slot = Math.round((marker.time - start) / (end - start) * 500)
    if (!marker.logOnly || !stops.has(slot) || stops.get(slot)?.logOnly) stops.set(slot, marker)
  }
  const parts = controller.store.getState().scene.parts
  const notes = done.all()
  const handMarks = useMemo(() => {
    if (end <= start || !notes.length) return null
    const names = new Map(parts.map(p => [p.id, p.name || p.id]))
    const nameOf = (id: string) => names.get(id) ?? id
    // what was done at nearly the same moment shares a mark, which names all of it
    const slots = new Map<number, (typeof notes)[number][]>()
    for (const n of notes) {
      if (n.t < start || n.t > end) continue
      const slot = Math.round((n.t - start) / (end - start) * 500)
      const at = slots.get(slot)
      if (at) at.push(n)
      else slots.set(slot, [n])
    }
    return Array.from(slots, ([slot, here]) => {
      const n = here[0]!
      const label = t(M.marker, { time: n.t.toFixed(3), message: here.map(x => interventionLabel(x, nameOf)).join('; ') })
      return <button key={'hand' + slot} className="rec-marker rec-intervention" style={{ left: slot / 5 + '%' }}
        title={label} aria-label={label} onClick={() => r.seek(n.t)} />
    })
  }, [notes, parts, start, end, r])
  const cut = controller.sim.replayCut
  const cutLabel = cut ? replayCutLabel(cut) : null
  const endText = end.toFixed(3)
  const offsetMinWidth = end >= 100 ? '7.4ch' : end >= 10 ? '6.4ch' : '5.5ch'
  return <div className="rec-strip" data-review={!!r.preview}>
    <div className="rec-transport">
      <div className="rec-transport-btns segmented" role="group">
        <button title={withKey(t(M.previous), 'replay.previous')} aria-label={t(M.previous)} disabled={time <= start} onClick={() => runCommand('replay.previous')}><StepIcon back /></button>
        <button data-tutorial="replay-play" data-playing={playing || undefined} aria-label={t(playing ? M.pause : M.play)} title={withKey(t(playing ? M.pause : M.play), 'sim.playPause')}
          onClick={() => runCommand('replay.playPause')}>{playing ? <PauseIcon /> : <PlayIcon />}</button>
        <button title={withKey(t(M.next), 'replay.next')} aria-label={t(M.next)} disabled={!r.review.branch && time >= end} onClick={() => runCommand('replay.next')}><StepIcon /></button>
      </div>
      <span className="rec-speed">
        <select value={speed} data-boosted={speed !== 1 || undefined} title={speedKeys ? `${t(M.speed)} (${speedKeys})` : t(M.speed)} aria-label={t(M.speed)} onChange={e => r.setSpeed(Number(e.target.value))}>
          {PLAYBACK_SPEEDS.map(rate => <option key={rate} value={rate}>{rate}×</option>)}
        </select>
        <svg className="rec-chevron" width="9" height="5" viewBox="0 0 10 6" aria-hidden="true"><path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </span>
    </div>
    <div className="rec-track" data-branch={!!r.review.branch || undefined} style={{ '--progress': progress } as CSSProperties}>
      <input type="range" aria-label={t(M.timeline)} min={start} max={end} step="any"
        value={time} onChange={e => r.seek(e.target.valueAsNumber)} />
      <div>
        {cut && cutLabel && cut.t < end && <span className="rec-cut" title={cutLabel.reason}
          style={{ left: Math.max(0, (cut.t - start) / (end - start || 1)) * 100 + '%' }} />}
        {markers}{handMarks}
        {Array.from(stops, ([slot, { time, logOnly }]) => {
          const label = t(logOnly ? M.logpoint : M.breakpoint, { time: time.toFixed(3) })
          return <button key={'pause' + slot} className="rec-marker rec-breakpoint" data-log={!!logOnly} style={{ left: slot / 5 + '%' }}
            title={label} aria-label={label} onClick={() => r.seek(time)} />
        })}
      </div>
    </div>
    <time className="rec-time">
      <span className="rec-time-cur" style={{ minWidth: `${endText.length}ch` }}>{time.toFixed(3)}</span>
      <span className="rec-time-sep">/</span>
      <span className="rec-time-end">{endText} {'s' /* i18n-ok: unit */}</span>
    </time>
    <div className="rec-status">
    {cutLabel && <span className="rec-badge rec-cut-label" title={cutLabel.reason}>{cutLabel.label}</span>}
    {r.preview ? <>
      {!r.review.branch && <strong title={position} aria-label={position}>
        <ReplayIcon />{t(M.reviewing)}
        <span style={{ minWidth: offsetMinWidth }}>{delay < 0.005 ? t(M.seconds, { time: '0.00' }) : t(M.offset, { time: delay.toFixed(2) })}</span>
      </strong>}
      <ReplayInspector controller={controller} />
      {r.preview.gap && !r.review.verified && <span className="rec-badge rec-gap">{t(M.gap)}</span>}
      <span className="rec-sep" aria-hidden="true" />
      {controller.rewindable && !r.review.branch && <ResumeButton controller={controller} />}
      {running && <button data-tutorial="replay-live" className="rec-live" title={t(M.returnHint)}
        aria-label={t(M.live)} onClick={() => r.leave()}>
        {t(M.liveLabel)}
      </button>}
    </> : <>
      {running && !controller.store.getState().paused && <span className="rec-hint">{t(M.hint)}</span>}
    </>}
    <button data-tutorial={r.preview && !running ? 'replay-live' : undefined} className="rec-icon-btn rec-close" aria-label={t(M.close)} title={withKey(t(M.close), 'ui.cancel')} onClick={() => runCommand('replay.exit')}>
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
        <path d="M2.5 2.5l7 7M9.5 2.5l-7 7" />
      </svg>
    </button>
    </div>
  </div>
}

function ResumeButton({ controller }: { controller: EditorController }) {
  const [busy, setBusy] = useState(false)
  return <button className="rec-resume" disabled={busy || !controller.canResume} title={t(M.resumeHint)} onClick={() => {
    setBusy(true)
    controller.resumeFromStep().catch(console.error).finally(() => setBusy(false))
  }}>{t(M.resume)}</button>
}
