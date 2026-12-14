import { useCallback, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactNode, RefObject } from 'react'
import { FLOW_FACT_KINDS, STALL_TIME, sameEvent, type EventMatch, type BreakpointHit, type FlowFactKind } from '../../core/flow/flowFacts'
import { ignoredEvent, MAX_EVENT_RULES } from '../../core/flow/eventRules'
import { editEventRule } from '../eventRules'
import type { FlowFactLog } from '../../core/flow/flowFactLog'
import { defineMessages, t } from '../../core/i18n'
import { memoizeByParticipants } from '../../core/memoParts'
import type { EditorController } from '../controller'
import { aimCameraAt } from '../controller/aimCamera'
import { afterLabel } from '../interventionLabel'
import { ReplayIcon } from './RecordingTimeline'
import { ExportIcon, OverflowIcon, PauseIcon } from './toolbarIcons'
import './events.css'

const M = defineMessages('events', {
  dropped: 'Dropped', tipped: 'Tipped', stalled: 'Stalled', flicker: 'Sensor flicker',
  lost: 'Fell below ground', failed: 'Robot failure', inside: 'Spawn overlap', through: 'Passed through solid',
  all: 'All events', search: 'Search events by part or cargo #', export: 'Export JSON',
  time: 'Time', event: 'Event', component: 'Component', product: 'Product', details: 'Details',
  breaks: 'Breakpoints', configure: 'Configure breakpoints', title: 'Simulation breakpoints',
  pause: 'Automatically pause the simulation when any selected condition occurs.',
  delay: 'Stall duration in seconds', clear: 'Clear all', done: 'Done', remove: 'Remove breakpoint',
  confirmClear: 'Clear custom rules too?', actions: 'Event actions',
  products: 'Products', collisions: 'Collisions', equipment: 'Equipment', custom: 'Custom breakpoints',
  drop: 'A product falls to the floor', tip: 'A product tips over', stall: 'A product stalls on a running conveyor',
  fall: 'A product falls below ground', overlap: 'A product spawns inside a solid',
  pass: 'A moving part or load passes through a solid', sensor: 'A sensor flickers', robot: 'A robot operation fails',
  empty: 'No simulation events yet', auto: 'Events show what happens during a simulation, including dropped cargo, stalls and sensor changes.',
  explain: 'Use breakpoints to pause when an event occurs.', agent: 'Set by agent',
  none: 'No events match these filters.', reset: 'Clear filters', focus: 'Focus on the recorded location',
  replay: 'Replay event at {time} s', unavailable: 'No recording at {time} s',
  total: { one: '{count} event', other: '{count} events' },
  omitted: { one: '{count} additional event was not stored.', other: '{count} additional events were not stored.' },
  paused: 'Simulation paused at {time} s · Breakpoint triggered',
  began: 'Event started at {time} s', review: 'Review event', resume: 'Resume',
  stallRule: '{rule} for {seconds} s',
  variable: 'PLC variable {name} changes',
  zone: 'A product enters {area}',
  zoneCargo: 'Cargo #{id} enters {area}',
  again: 'Pause when this happens again',
  ignoreOn: 'Ignore “{event}” on {part}', ignoreAll: 'Ignore “{event}” everywhere',
  ignored: 'Ignored', manage: 'Manage ignored events', show: 'Show ignored events',
  ignoreEdit: 'Ignore event', restoreEdit: 'Remove event ignore rule', restore: 'Remove rule',
  global: '{event} · All components', muted: 'Ignored events cannot pause the simulation.',
  rulesHelp: 'These project rules hide matching events and prevent them from pausing the simulation. The run log keeps the evidence.',
  hidden: 'All recorded events are ignored', unavailableEdit: 'Open an editable project to change ignore rules.',
  limit: 'Remove an ignore rule before adding another.',
  already: 'Already set to pause on this event',
  repeat: '{event} · {part}', anyPart: 'No component',
  changed: '{key} changed from {before} to {after} at {time} s',
  entered: 'Cargo #{id} entered {part} / {link} at {time} s',
})

function focus(controller: EditorController, fact: BreakpointHit): void {
  if (fact.kind === 'variable') return
  const { store, view } = controller
  if (fact.part && store.getState().scene.parts.some(p => p.id === fact.part)) store.select(fact.part)
  aimCameraAt(view, fact.at)
}

/** Where a menu opened from an element starts: under its left edge. */
function below(el: Element): { x: number; y: number } {
  const rect = el.getBoundingClientRect()
  return { x: rect.left, y: rect.bottom + 2 }
}

const partNames = memoizeByParticipants(() => true, parts => new Map(parts.map(p => [p.id, p.name])))

function repeatLabel(rule: EventMatch, names: ReadonlyMap<string, string | undefined>): string {
  const name = rule.part ? names.get(rule.part) || rule.part : t(M.anyPart)
  return t(M.repeat, { event: t(M[rule.kind]), part: rule.link ? name + ' / ' + rule.link : name })
}

function IgnoredSettings({ controller, close }: { controller: EditorController; close: () => void }) {
  const { store, sim } = controller
  const log = sim.flowFacts
  const { scene, readOnly, packageEdit } = store.getState()
  const names = partNames(scene.parts)
  return <div className="event-settings">
    <header><strong>{t(M.manage)}</strong><p>{t(M.rulesHelp)}</p></header>
    <div className="event-conditions">
      <label><input type="checkbox" checked={log.showIgnored} onChange={e => log.showIgnoredEvents(e.target.checked)} />
        {t(M.show)}</label>
      {log.ignored?.map(rule => {
        const label = rule.part ? repeatLabel(rule, names) : t(M.global, { event: t(M[rule.kind]) })
        return <div className="event-custom event-rule" key={JSON.stringify(rule)}>
          <span title={rule.part}>{label}</span>
          <button disabled={readOnly || !!packageEdit} onClick={() => {
            if (log.ignored?.length === 1) close()
            editEventRule(store, rule, false, t(M.restoreEdit))
          }}>{t(M.restore)}</button>
        </div>
      })}
    </div>
    <footer><button className="event-done" onClick={close}>{t(M.done)}</button></footer>
  </div>
}

function RepeatMenu({ controller, target, close, manage }: {
  manage: () => void
  controller: EditorController
  target: { rule: EventMatch; x: number; y: number }
  close: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const { rule, x, y } = target
  const log = controller.sim.flowFacts
  const config = log.breakpoints
  const { scene, readOnly, packageEdit } = controller.store.getState()
  const names = partNames(scene.parts)
  const muted = ignoredEvent(log.ignored, rule)
  const part = rule.part && (names.get(rule.part) || rule.part)
  function ignore(scope: EventMatch, name?: string) {
    if (ignoredEvent(log.ignored, scope)) return null
    const event = t(M[rule.kind])
    return <button onClick={() => {
      editEventRule(controller.store, scope, true, t(M.ignoreEdit))
      close()
    }}>{name ? t(M.ignoreOn, { event, part: name }) : t(M.ignoreAll, { event })}</button>
  }
  const repeats = config.repeats ?? []
  const existing = repeats.find(r => sameEvent(r, rule))
  const armed = config.kinds.includes(rule.kind) || (existing && !existing.disabled)
  useLayoutEffect(() => {
    const el = ref.current!
    el.showPopover()
    el.style.left = Math.max(8, Math.min(x, window.innerWidth - el.offsetWidth - 8)) + 'px'
    el.style.top = Math.max(8, Math.min(y, window.innerHeight - el.offsetHeight - 8)) + 'px'
    el.querySelector<HTMLButtonElement>('button:enabled')?.focus()
  }, [x, y])
  return <div ref={ref} popover="auto" className="event-flyout event-repeat" onToggle={e => {
    if (!e.currentTarget.matches(':popover-open')) close()
  }}>
    <span>{repeatLabel(rule, names)}</span>
    <button disabled={muted || !!armed} onClick={() => {
      controller.sim.setFlowBreakpoints({ ...config, repeats: existing
        ? repeats.map(r => r === existing ? rule : r)
        : [...repeats, rule] })
      close()
    }}>{t(muted ? M.muted : armed ? M.already : M.again)}</button>
    {readOnly || packageEdit ? <span>{t(M.unavailableEdit)}</span>
      : (log.ignored?.length ?? 0) >= MAX_EVENT_RULES ? <span>{t(M.limit)}</span> : <>
        {part && rule.link && ignore(rule, part + ' / ' + rule.link)}
        {part && ignore({ kind: rule.kind, part: rule.part }, part)}
        {ignore({ kind: rule.kind })}
      </>}
    {!!log.ignored?.length && <button onClick={() => { close(); manage() }}>{t(M.manage)}</button>}
  </div>
}

function Flyout({ id, anchor, label, children }: {
  id: string
  anchor: RefObject<HTMLButtonElement | null>
  label: string
  children: (close: () => void) => ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  useLayoutEffect(() => {
    const el = ref.current!
    const button = anchor.current
    if (!open || !button) return
    function place() {
      const rect = button!.getBoundingClientRect()
      const top = rect.top - el.offsetHeight - 5
      const below = rect.bottom + 5
      el.style.left = Math.max(8, Math.min(rect.right, window.innerWidth - 8) - el.offsetWidth) + 'px'
      el.style.top = Math.max(8, Math.min(top >= 8 ? top : below, window.innerHeight - el.offsetHeight - 8)) + 'px'
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(el)
    window.addEventListener('resize', place)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', place)
    }
  }, [open, anchor])
  return <div ref={ref} id={id} role="dialog" aria-label={label} popover="auto" className="event-flyout"
    onToggle={e => setOpen(e.currentTarget.matches(':popover-open'))}>
    {open && children(() => ref.current?.hidePopover())}
  </div>
}

function BreakpointSettings({ controller, close }: { controller: EditorController; close: () => void }) {
  const { sim, store } = controller
  const config = sim.flowFacts.breakpoints
  const { kinds, stallSeconds, variable, zone } = config
  const names = partNames(store.getState().scene.parts)
  const repeats = config.repeats ?? []
  const rules = sim.flowFacts.ignored
  // Clearing the checkboxes is cheap to redo. Rules an agent set or a right-click added are not, so those take a second click.
  const [confirming, setConfirming] = useState(false)
  const costly = !!(variable || zone || repeats.length || config.setByAgent?.length)
  const area = zone && (names.get(zone.part) || zone.part) + ' / ' + zone.link
  const zoneText = zone && area && (zone.cargo === undefined ? t(M.zone, { area }) : t(M.zoneCargo, { area, id: zone.cargo }))
  function condition(kind: FlowFactKind, label: string) {
    const checked = kinds.includes(kind)
    return <label><input type="checkbox" checked={checked}
      onChange={() => sim.setFlowBreakpoints({ ...config, setByAgent: config.setByAgent?.filter(k => k !== kind), kinds: checked ? kinds.filter(v => v !== kind) : [...kinds, kind] })} />
      {label}{ignoredEvent(rules, { kind }) && <small>{t(M.ignored)}</small>}{checked && config.setByAgent?.includes(kind) && <small>{t(M.agent)}</small>}</label>
  }
  function custom(label: string, details: string, disabled: boolean | undefined, toggle: () => void, remove: () => void, agent = false) {
    return <div className="event-custom">
      <label><input type="checkbox" checked={!disabled} onChange={toggle} />
        <span>{label}{details !== label && <small>{details}</small>}{agent && <small>{t(M.agent)}</small>}</span>
      </label>
      <button aria-label={t(M.remove)} title={t(M.remove)} onClick={remove}>×</button>
    </div>
  }
  return <div className="event-settings">
    <header><strong>{t(M.title)}</strong><p>{t(M.pause)}</p></header>
    <div className="event-conditions">
      <h4>{t(M.products)}</h4>
      {condition('dropped', t(M.drop))}
      {condition('tipped', t(M.tip))}
      {condition('lost', t(M.fall))}
      <div className="event-stall">
        {condition('stalled', t(M.stall))}
        {(kinds.includes('stalled') || repeats.some(r => r.kind === 'stalled')) && <label>
          <input type="number" min={STALL_TIME} step="any" aria-label={t(M.delay)} defaultValue={stallSeconds}
            onChange={e => { if (e.target.validity.valid && e.target.value) sim.setFlowBreakpoints({ ...config, stallSeconds: e.target.valueAsNumber }) }}
            onBlur={e => { e.target.value = String(sim.flowFacts.breakpoints.stallSeconds) }} />
          <span>{'s' /* i18n-ok: unit */}</span>
        </label>}
      </div>
      <h4>{t(M.collisions)}</h4>
      {condition('inside', t(M.overlap))}
      {condition('through', t(M.pass))}
      <h4>{t(M.equipment)}</h4>
      {condition('flicker', t(M.sensor))}
      {condition('failed', t(M.robot))}
      {(variable || zone || repeats.length > 0) && <h4>{t(M.custom)}</h4>}
      {variable && custom(config.variableLabel || t(M.variable, { name: variable }), variable, config.variableDisabled,
        () => sim.setFlowBreakpoints({ ...config, variableDisabled: !config.variableDisabled }),
        () => sim.setFlowBreakpoints({ ...config, variable: undefined, variableDisabled: undefined, variableLabel: undefined, setByAgent: config.setByAgent?.filter(k => k !== 'variable') }), config.setByAgent?.includes('variable'))}
      {zoneText && custom(config.zoneLabel || zoneText, zoneText, config.zoneDisabled,
        () => sim.setFlowBreakpoints({ ...config, zoneDisabled: !config.zoneDisabled }),
        () => sim.setFlowBreakpoints({ ...config, zone: undefined, zoneDisabled: undefined, zoneLabel: undefined, setByAgent: config.setByAgent?.filter(k => k !== 'zone') }), config.setByAgent?.includes('zone'))}
      {repeats.map(rule => <div key={JSON.stringify([rule.kind, rule.part, rule.link])}>
        {custom(repeatLabel(rule, names), ignoredEvent(rules, rule) ? t(M.muted) : rule.part || t(M.anyPart), rule.disabled,
          () => sim.setFlowBreakpoints({ ...config, repeats: repeats.map(r => r === rule ? { ...r, disabled: !r.disabled } : r) }),
          () => sim.setFlowBreakpoints({ ...config, repeats: repeats.filter(r => r !== rule) }))}
      </div>)}
    </div>
    <footer>
      <button disabled={!kinds.length && !variable && !zone && !repeats.length} className={confirming ? 'event-confirm' : undefined}
        onBlur={() => setConfirming(false)} onClick={() => {
          if (costly && !confirming) {
            setConfirming(true)
            return
          }
          setConfirming(false)
          sim.setFlowBreakpoints({ kinds: [], stallSeconds })
        }}>{t(confirming ? M.confirmClear : M.clear)}</button>
      <button className="event-done" onClick={close}>{t(M.done)}</button>
    </footer>
  </div>
}

function PauseBanner({ controller, pause }: {
  controller: EditorController
  pause: NonNullable<FlowFactLog['pause']>
}) {
  const { hit, rules, time } = pause
  const names = partNames(controller.store.getState().scene.parts)
  const r = controller.recording
  const h = r.history
  const canReview = useSyncExternalStore(r.subscribe, () => h.count > 0 && hit.t >= h.start && hit.t <= h.end)
  let rule: string
  let detail: string
  if (hit.kind === 'variable') {
    rule = rules.variableLabel || t(M.variable, { name: hit.variable })
    detail = t(M.changed, { key: hit.variable, before: String(hit.before), after: String(hit.after), time: hit.t.toFixed(3) })
  } else if (hit.kind === 'zone') {
    const part = names.get(hit.part) || hit.part
    const area = part + ' / ' + hit.link
    const id = rules.zone?.cargo
    rule = rules.zoneLabel || (id === undefined ? t(M.zone, { area }) : t(M.zoneCargo, { area, id }))
    detail = t(M.entered, { id: hit.cargo, part, link: hit.link, time: hit.t.toFixed(3) })
  } else {
    rule = rules.kinds.includes(hit.kind) ? t(M[hit.kind]) : repeatLabel(hit, names)
    if (hit.kind === 'stalled') rule = t(M.stallRule, { rule, seconds: rules.stallSeconds })
    detail = hit.message
  }

  return <div className="event-hit">
    <div role="status">
      <strong>{t(M.paused, { time: time.toFixed(3) })}</strong>
      <div><b>{rule}</b> · {detail}</div>
      {hit.t.toFixed(3) !== time.toFixed(3) && <small>{t(M.began, { time: hit.t.toFixed(3) })}</small>}
    </div>
    <div className="event-actions">
      <button disabled={!canReview} title={canReview ? undefined : t(M.unavailable, { time: hit.t.toFixed(3) })}
        onClick={() => { r.seek(hit.t); focus(controller, hit) }}>{t(M.review)}</button>
      <button onClick={() => controller.setPaused(false)}>{t(M.resume)}</button>
    </div>
  </div>
}

export default function EventsPanel({ controller }: { controller: EditorController }) {
  const { sim, store } = controller
  const log = sim.flowFacts
  useSyncExternalStore(useCallback(fn => log.subscribe(fn), [log]), () => log.rev())
  const interventions = sim.interventions
  useSyncExternalStore(useCallback(fn => interventions.subscribe(fn), [interventions]), () => interventions.rev())
  const [kind, setKind] = useState('')
  const [query, setQuery] = useState('')
  const r = controller.recording
  const h = r.history
  // Refresh rewind availability only when the retained range crosses an event.
  useSyncExternalStore(r.subscribe, () => {
    const facts = log.shown()
    return h.count ? h.start + '/' + facts.reduce((n, f) => n + Number(f.t <= h.end), 0) : ''
  })
  const count = log.activeCount
  const [target, setTarget] = useState<{ rule: EventMatch; x: number; y: number } | null>(null)
  const breaks = useRef<HTMLButtonElement>(null)
  const settingsId = useId()
  const ignoredButton = useRef<HTMLButtonElement>(null)
  const ignoredId = useId()
  const rules = log.ignored
  const hidden = log.size > 0 && !log.shown().length
  const pause = log.pause
  const parts = store.getState().scene.parts
  const names = partNames(parts)
  const nameOf = (id: string) => names.get(id) || id
  const search = query.trim().toLowerCase()
  const rows = log.shown().filter(f => {
    if (kind && kind !== f.kind) return false
    if (!search) return true
    if (search.startsWith('#')) return f.cargo !== undefined && String(f.cargo) === search.slice(1)
    return [f.part, f.part && names.get(f.part), f.cargoPart, f.cargoName, f.cargo].some(v => v != null && String(v).toLowerCase().includes(search))
  }).reverse()
  function download() {
    const data = JSON.stringify({ events: rows, ignoredEvents: rules, overflow: log.overflow, breakpoints: log.breakpoints, lastHit: log.lastHit }, null, 2)
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([data], { type: 'application/json' }))
    a.download = 'simulation-events.json'
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  }

  return <section className="sim-events">
    <div className="event-tools">
      <select aria-label={t(M.all)} value={kind} onChange={e => setKind(e.target.value)}>
        <option value="">{t(M.all)}</option>
        {FLOW_FACT_KINDS.map(k => <option key={k} value={k}>{t(M[k])}</option>)}
      </select>
      <input type="search" aria-label={t(M.search)} placeholder={t(M.search)} value={query} onChange={e => setQuery(e.target.value)} />
      <span className="event-total">{t(M.total, { count: rows.length })}</span>
      <button ref={breaks} popoverTarget={settingsId} className="event-breaks" data-armed={count > 0}>
        <PauseIcon />{t(M.breaks)} {count > 0 && <span>{count}</span>}
      </button>
      {!!rules?.length && <button ref={ignoredButton} popoverTarget={ignoredId} title={t(M.manage)}
        aria-label={t(M.manage)} className="event-ignored">{t(M.ignored)} ({rules.length})</button>}
      <button disabled={!rows.length} onClick={download} aria-label={t(M.export)} title={t(M.export)}><ExportIcon /></button>
    </div>
    <Flyout id={settingsId} anchor={breaks} label={t(M.title)}>
      {close => <BreakpointSettings controller={controller} close={close} />}
    </Flyout>
    {!!rules?.length && <Flyout id={ignoredId} anchor={ignoredButton} label={t(M.manage)}>
      {close => <IgnoredSettings controller={controller} close={close} />}
    </Flyout>}
    {target && <RepeatMenu controller={controller} target={target} close={() => setTarget(null)}
      manage={() => ignoredButton.current?.click()} />}
    {pause && <PauseBanner controller={controller} pause={pause} />}
    <div className="event-scroll">
      {log.overflow > 0 && <span>{t(M.omitted, { count: log.overflow })}</span>}
      {!rows.length && (!pause || !!log.size || !!kind || !!query) && <div className="event-empty">
        {hidden ? <>
          <strong>{t(M.hidden)}</strong>
          <button onClick={() => log.showIgnoredEvents(true)}>{t(M.show)}</button>
        </> : log.size || kind || query ? <>
          <strong>{t(M.none)}</strong>
          <button onClick={() => { setKind(''); setQuery('') }}>{t(M.reset)}</button>
        </> : <>
          <strong>{t(M.empty)}</strong>
          <p>{t(M.auto)}</p>
          <p>{t(M.explain)}</p>
          <button popoverTarget={settingsId}>{t(M.configure)}</button>
        </>}
      </div>}
      {!!rows.length && <div className="event-columns">
        <span>{t(M.time)}</span><span>{t(M.event)}</span><span>{t(M.component)}</span>
        <span>{t(M.product)}</span><span>{t(M.details)}</span>
      </div>}
      {rows.map(f => { const after = interventions.before(f); return <div key={f.id} className="event-entry">
        <button className="event-row" title={t(M.focus)} onClick={() => focus(controller, f)}
        onContextMenu={e => {
          e.preventDefault()
          e.stopPropagation()
          // the context-menu key reports no pointer position: open by the row instead of the window's corner
          const at = e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : below(e.currentTarget)
          setTarget({ rule: { kind: f.kind, part: f.part, link: f.link }, ...at })
        }}>
        <time>{f.t.toFixed(3)} {'s' /* i18n-ok: unit */}</time>
        <strong data-kind={f.kind}>{t(M[f.kind])}
          {log.showIgnored && ignoredEvent(rules, f) && <small className="event-muted">{t(M.ignored)}</small>}
        </strong>
        <span title={f.part}>{f.part ? (names.get(f.part) || f.part) : ''}</span>
        <span>{f.cargoName}{f.cargo !== undefined && <span className={f.cargoName ? 'event-product-id' : undefined}>#{f.cargo}</span>}</span>
        <span>{f.message}{after && <small className="event-after">{afterLabel(after, nameOf)}</small>}</span>
        </button>
        {h.count > 0 && <button className="event-replay"
          disabled={f.t < h.start || f.t > h.end || store.getState().liveFollowing}
          aria-label={t(M.replay, { time: f.t.toFixed(3) })}
          title={t(f.t < h.start || f.t > h.end ? M.unavailable : M.replay, { time: f.t.toFixed(3) })}
          onClick={() => { r.seek(f.t); focus(controller, f) }}><ReplayIcon /></button>}
        <button className="event-more" aria-label={t(M.actions)} title={t(M.actions)} aria-haspopup="menu"
          onClick={e => setTarget({ rule: { kind: f.kind, part: f.part, link: f.link }, ...below(e.currentTarget) })}>
          <OverflowIcon />
        </button>
      </div> })}
    </div>
  </section>
}
