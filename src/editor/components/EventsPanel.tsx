import { useCallback, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactNode, RefObject } from 'react'
import { hitParts } from '../program/breakpointParts'
import { conditionKeys } from '../../core/flow/conditions'
import { checkedPredicate } from '../program/breakpointTags'
import { useBreakpointTags } from './BreakpointPicker'
import { rigGeometryOf } from '../rigTree'
import { zoneKey, FLOW_FACT_KINDS, type EventMatch, type BreakpointHit, type FlowFactKind } from '../../core/flow/flowFacts'
import { getPackage } from '../../core/parts/partRegistry'
import { ignoredEvent, MAX_EVENT_RULES, matchesEvent, sameBreakpoint, type EventBreakpoint } from '../../core/flow/eventRules'
import { editEventRule } from '../eventRules'
import { repeatKey, type FlowFactLog } from '../../core/flow/flowFactLog'
import { defineMessages, t } from '../../core/i18n'
import { memoizeByParticipants } from '../../core/memoParts'
import type { EditorController } from '../controller'
import { aimCameraAt } from '../controller/aimCamera'
import { afterLabel } from '../interventionLabel'
import { ReplayIcon } from './RecordingTimeline'
import { ExportIcon, OverflowIcon, PauseIcon } from './toolbarIcons'
import { BreakpointBuilder, conditionLabel, type BreakpointTarget } from './BreakpointBuilder'
import './events.css'

const M = defineMessages('events', {
  dropped: 'Dropped', tipped: 'Tipped', stalled: 'Stalled', flicker: 'Sensor flicker',
  lost: 'Fell below ground', failed: 'Robot failure', inside: 'Spawn overlap', through: 'Passed through solid',
  all: 'All events', search: 'Search events…', export: 'Export JSON',
  time: 'Time', event: 'Event', component: 'Component', product: 'Product', details: 'Details',
  breaks: 'Breakpoints', configure: 'Configure breakpoints',
  clear: 'Clear all', done: 'Done', remove: 'Remove breakpoint',
  confirmClear: 'Clear all breakpoints?', actions: 'Event actions',
  noRules: 'No breakpoints yet', anyProduct: 'Any product', anywhere: 'Anywhere',
  missingProduct: 'Product unavailable',
  drop: 'A product falls to the floor', tip: 'A product tips over', stall: 'A product stalls on a running conveyor',
  fall: 'A product falls below ground', overlap: 'A product spawns inside a solid',
  pass: 'A moving part or load passes through a solid', sensor: 'A sensor flickers', robot: 'A robot operation fails',
  empty: 'No simulation events yet', auto: 'Events show what happens during a simulation, including dropped cargo, stalls and sensor changes.',
  explain: 'Use breakpoints to pause or log an event while the simulation continues.', agent: 'Set by agent',
  logOnly: 'Log only', pauseAction: 'Pause simulation', logged: 'Logpoint hit',
  none: 'No events match these filters.', reset: 'Clear filters', focus: 'Focus on the recorded location',
  replay: 'Replay event at {time} s', unavailable: 'No recording at {time} s',
  total: { one: '{count} event', other: '{count} events' },
  omitted: { one: '{count} additional event was not stored.', other: '{count} additional events were not stored.' },
  paused: 'Simulation paused at {time} s · Breakpoint triggered',
  began: 'Event started at {time} s', review: 'Replay from here', resume: 'Resume',
  stallRule: '{rule} for {seconds} s',
  variable: 'PLC variable {name} changes',
  zone: 'A product enters {area}',
  zoneCargo: 'Cargo #{id} enters {area}',
  again: 'Pause when this happens again',
  ignoreOn: 'Ignore “{event}” on {part}', ignoreAll: 'Ignore “{event}” everywhere',
  ignored: 'Ignored', ignoreRules: 'Ignore rules ({count})', manage: 'Manage ignore rules', show: 'Show ignored events',
  ignoreEdit: 'Ignore event', restoreEdit: 'Remove event ignore rule', restore: 'Remove rule',
  global: '{event} · All components', muted: 'Ignored events cannot pause the simulation.',
  rulesHelp: 'These project rules hide matching events and prevent them from pausing the simulation. The run log keeps the evidence.',
  unavailableEdit: 'Open an editable project to change ignore rules.',
  limit: 'Remove an ignore rule before adding another.',
  already: 'A breakpoint is already set for this event',
  repeat: '{event} · {part}', anyPart: 'No component',
  changed: '{key} changed from {before} to {after} at {time} s',
  rewind: 'Rewind 2 s', step: 'Step', locate: 'Focus component', focusMany: 'Focus components',
  missingPart: 'Component unavailable', missingZone: 'Detection zone unavailable',
  disabledRule: 'Disabled', value: '{key} = {value}', fired: 'Breakpoint hit',
  disable: 'Disable all', restoreEnabled: 'Restore enabled', suspended: 'All breakpoints are suspended.',
  edit: 'Edit breakpoint', hits: { one: '{count} hit', other: '{count} hits' },
  add: 'Add breakpoint', once: 'Trigger once', matched: 'Condition met at {time} s',
  exit: 'A product exits {area}', exitCargo: 'Cargo #{id} exits {area}',
  exited: 'Cargo #{id} exited {part} / {link} at {time} s',
  entered: 'Cargo #{id} entered {part} / {link} at {time} s',
})

function focus(controller: EditorController, fact: BreakpointHit): void {
  if (fact.kind === 'variable' || fact.kind === 'condition') return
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

const eventLabels = { dropped: M.drop, tipped: M.tip, stalled: M.stall, lost: M.fall, inside: M.overlap,
  through: M.pass, flicker: M.sensor, failed: M.robot }
function eventLabel(kind: FlowFactKind): string {
  return t(eventLabels[kind])
}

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
  const existing = repeats.find(r => sameBreakpoint(r, rule))
  const armed = config.kinds.includes(rule.kind) || repeats.some(r => matchesEvent(r, rule))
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
        ? repeats.map(r => r === existing ? { ...r, disabled: false, logOnly: false } : r)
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

function BreakpointSettings({ controller, close, initial }: { initial?: BreakpointTarget; controller: EditorController; close: () => void }) {
  const { sim, store } = controller
  const config = sim.flowFacts.breakpoints
  const { kinds, stallSeconds, variable, zone } = config
  const names = partNames(store.getState().scene.parts)
  const repeats = config.repeats ?? []
  const rules = sim.flowFacts.ignored
  const [confirming, setConfirming] = useState(false)
  const [target, setTarget] = useState(initial)
  const conditions = config.conditions ?? []
  const zones = config.zones ?? []
  const { tags } = useBreakpointTags(controller, !target && (!!variable || conditions.length > 0))
  function issue(edit: BreakpointTarget) {
    if (edit.event?.productId && !getPackage(edit.event.productId)) return t(M.missingProduct)
    const test = edit.rule?.test
    if (tags && test?.type === 'expression') return checkedPredicate(test.predicate, tags).error
    if (tags && test && 'key' in test) return tags.error(test.key, test.type !== 'change')
    if (tags && edit.variable && variable) return tags.error(variable)
    const id = edit.zone?.part ?? edit.event?.part
    if (id) {
      const part = store.getState().scene.parts.find(p => p.id === id)
      if (!part) return t(M.missingPart)
      if (edit.zone && !rigGeometryOf(part)?.links.some(l => l.zone && l.name === edit.zone?.link)) return t(M.missingZone)
    }
  }
  if (target) return <BreakpointBuilder controller={controller} target={target} done={() => setTarget(undefined)} />
  const hasRules = !!(conditions.length || zones.length || variable || zone || repeats.length || kinds.length)
  const area = zone && (names.get(zone.part) || zone.part) + ' / ' + zone.link
  const zoneText = zone && area && (zone.cargo === undefined ? t(zone.exit ? M.exit : M.zone, { area }) : t(zone.exit ? M.exitCargo : M.zoneCargo, { area, id: zone.cargo }))
  function hits(id: string) {
    return <small className="break-count">{t(M.hits, { count: sim.flowFacts.hitCount(id) })}</small>
  }
  function physical(rule: EventBreakpoint, general = false) {
    const key = general ? rule.kind : repeatKey(rule)
    const location = rule.part ? names.get(rule.part) || rule.part : t(rule.anyLink ? M.anywhere : M.anyPart)
    const label = eventLabel(rule.kind)
    const details = [
      (rule.kind === 'dropped' || rule.kind === 'tipped') && (rule.productId ? getPackage(rule.productId)?.name || rule.productId : t(M.anyProduct)),
      rule.link ? location + ' / ' + rule.link : location,
      rule.once && t(M.once),
      ignoredEvent(rules, rule) && t(M.muted),
    ].filter(Boolean).join(' \u00b7 ')
    function change(remove: boolean) {
      const next = { ...rule, disabled: !rule.disabled }
      if (general) {
        sim.setFlowBreakpoints({ ...config, kinds: kinds.filter(k => k !== rule.kind),
          setByAgent: config.setByAgent?.filter(k => k !== rule.kind), repeats: remove ? repeats : [...repeats, next] })
      } else {
        sim.setFlowBreakpoints({ ...config, repeats: remove ? repeats.filter(r => r !== rule) : repeats.map(r => r === rule ? next : r) })
      }
    }
    return <div key={key}>{custom(key, { event: rule, general },
      rule.kind === 'stalled' ? t(M.stallRule, { rule: label, seconds: stallSeconds }) : label, details,
      rule.disabled, () => change(false), () => change(true), general && config.setByAgent?.includes(rule.kind))}</div>
  }
  function custom(id: string, edit: BreakpointTarget, label: string, details: string, disabled: boolean | undefined, toggle: () => void, remove: () => void, agent = false) {
    const problem = issue(edit)
    const logOnly = edit.rule?.logOnly || edit.zone?.logOnly || edit.event?.logOnly
    return <div className="event-custom">
      <label><input type="checkbox" checked={!disabled} onChange={toggle} />
        <span className="break-action" data-log={!!logOnly} role="img" title={t(logOnly ? M.logOnly : M.pauseAction)}
          aria-label={t(logOnly ? M.logOnly : M.pauseAction)}>{logOnly ? <>&#9670;</> : <PauseIcon />}</span>
        <span>{label}{details !== label && <small>{details}</small>}{agent && <small>{t(M.agent)}</small>}
          {disabled && <small>{t(M.disabledRule)}</small>}
          {problem && <small className="break-issue" role="alert">{problem}</small>}</span>
      </label>
      {hits(id)}
      <button aria-label={t(M.edit)} title={t(M.edit)} onClick={() => setTarget(edit)}>&#9998;</button>
      <button aria-label={t(M.remove)} title={t(M.remove)} onClick={remove}>×</button>
    </div>
  }
  return <div className="event-settings" data-suspended={!!config.suspended}>
    <header className="break-controls">
      <strong>{t(M.breaks)}</strong>
      <button className="break-add" onClick={() => setTarget({})}>+ {t(M.add)}</button>
    </header>
    <div className="event-conditions">
      {config.suspended && <p role="status">{t(M.suspended)}</p>}
      {!hasRules && <p className="break-empty">{t(M.noRules)}</p>}
      {conditions.map(r => <div key={r.id}>
        {custom(r.id, { rule: r }, r.name || conditionLabel(r), [r.name && conditionLabel(r), r.once && t(M.once)].filter(Boolean).join(' \u00b7 ') || conditionLabel(r), r.disabled,
          () => sim.setFlowBreakpoints({ ...config, conditions: conditions.map(c => c === r ? { ...c, disabled: !c.disabled } : c) }),
          () => sim.setFlowBreakpoints({ ...config, conditions: conditions.filter(c => c !== r) }))}
      </div>)}
      {zones.map(z => {
        const area = (names.get(z.part) || z.part) + ' / ' + z.link
        const label = z.cargo === undefined ? t(z.exit ? M.exit : M.zone, { area }) : t(z.exit ? M.exitCargo : M.zoneCargo, { area, id: z.cargo })
        return <div key={zoneKey(z)}>
          {custom(zoneKey(z), { zone: z }, label, label, z.disabled,
            () => sim.setFlowBreakpoints({ ...config, zones: zones.map(item => item === z ? { ...z, disabled: !z.disabled } : item) }),
            () => sim.setFlowBreakpoints({ ...config, zones: zones.filter(item => item !== z) }))}
        </div>
      })}
      {kinds.map(kind => physical({ kind, anyLink: true }, true))}
      {repeats.map(rule => physical(rule))}
      {variable && custom('variable', { variable: true, key: variable }, config.variableLabel || t(M.variable, { name: variable }), variable, config.variableDisabled,
        () => sim.setFlowBreakpoints({ ...config, variableDisabled: !config.variableDisabled }),
        () => sim.setFlowBreakpoints({ ...config, variable: undefined, variableDisabled: undefined, variableLabel: undefined, setByAgent: config.setByAgent?.filter(k => k !== 'variable') }), config.setByAgent?.includes('variable'))}
      {zoneText && custom('zone', { zone }, config.zoneLabel || zoneText, zoneText, config.zoneDisabled,
        () => sim.setFlowBreakpoints({ ...config, zoneDisabled: !config.zoneDisabled }),
        () => sim.setFlowBreakpoints({ ...config, zone: undefined, zoneDisabled: undefined, zoneLabel: undefined, setByAgent: config.setByAgent?.filter(k => k !== 'zone') }), config.setByAgent?.includes('zone'))}
    </div>
    <footer>
      {hasRules && <button disabled={!config.suspended && !sim.flowFacts.activeCount}
        onClick={() => sim.setFlowBreakpoints({ ...config, suspended: !config.suspended })}>
        {t(config.suspended ? M.restoreEnabled : M.disable)}
      </button>}
      {hasRules && <button className={confirming ? 'event-confirm' : undefined}
        onBlur={() => setConfirming(false)} onClick={() => {
          if (!confirming) {
            setConfirming(true)
            return
          }
          setConfirming(false)
          sim.setFlowBreakpoints({ kinds: [], stallSeconds })
        }}>{t(confirming ? M.confirmClear : M.clear)}</button>}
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
  if (hit.kind === 'condition') {
    const { test } = hit.rule
    rule = hit.rule.name || conditionLabel(hit.rule)
    detail = 'key' in test
      ? t(M.changed, { key: test.key, before: String(hit.before), after: String(hit.after), time: hit.t.toFixed(3) })
      : hit.rule.name ? conditionLabel(hit.rule) : t(M.matched, { time: hit.t.toFixed(3) })
  } else if (hit.kind === 'variable') {
    rule = rules.variableLabel || t(M.variable, { name: hit.variable })
    detail = t(M.changed, { key: hit.variable, before: String(hit.before), after: String(hit.after), time: hit.t.toFixed(3) })
  } else if (hit.kind === 'zone') {
    const part = names.get(hit.part) || hit.part
    const area = part + ' / ' + hit.link
    const id = hit.zoneKey ? rules.zones?.find(z => zoneKey(z) === hit.zoneKey)?.cargo : rules.zone?.cargo
    rule = (!hit.zoneKey && rules.zoneLabel) || (id === undefined ? t(hit.exit ? M.exit : M.zone, { area }) : t(hit.exit ? M.exitCargo : M.zoneCargo, { area, id }))
    detail = t(hit.exit ? M.exited : M.entered, { id: hit.cargo, part, link: hit.link, time: hit.t.toFixed(3) })
  } else {
    const match = rules.repeats?.find(r => matchesEvent(r, hit))
    rule = rules.kinds.includes(hit.kind) || match?.anyLink && !match.part ? eventLabel(hit.kind) : repeatLabel(hit, names)
    if (hit.kind === 'stalled') rule = t(M.stallRule, { rule, seconds: rules.stallSeconds })
    detail = hit.message
  }

  const ids = hitParts(hit, controller.store.getState().scene.parts, controller.plcAliases)
  const devices = ids.map(id => names.get(id) || id).join(', ')
  const countKey = hit.kind === 'condition' ? hit.rule.id : hit.kind === 'zone' ? hit.zoneKey ?? 'zone'
    : hit.kind === 'variable' || rules.kinds.includes(hit.kind) ? hit.kind
      : repeatKey(rules.repeats?.find(r => matchesEvent(r, hit)) ?? hit)
  const count = controller.sim.flowFacts.hitCount(countKey)
  // The pause can arrive before its final recorded sample, after Review is already available.
  const canRewind = useSyncExternalStore(r.subscribe, () => h.count > 0 && time > h.start && time <= h.end)
  return <div className="event-hit">
    <div role="status">
      <strong>{t(M.paused, { time: time.toFixed(3) })}</strong>
      <div><b>{rule}</b> · {detail}</div>
      {hit.kind === 'condition' && hit.values?.map(([key, v]) =>
        <code key={key}>{t(M.value, { key, value: String(v) })}</code>)}
      <small>{[devices, count && t(M.hits, { count })].filter(Boolean).join(' \u00b7 ')}</small>
      {hit.t.toFixed(3) !== time.toFixed(3) && <small>{t(M.began, { time: hit.t.toFixed(3) })}</small>}
    </div>
    <div className="event-actions">
      {!!ids.length && <button onClick={() => { controller.store.selectMany(ids); controller.view.focusOn(ids) }}>
        {t(ids.length > 1 ? M.focusMany : M.locate)}
      </button>}
      <button disabled={!canRewind} onClick={() => r.seek(Math.max(h.start, time - 2))}>{t(M.rewind)}</button>
      <button disabled={!canReview} title={canReview ? undefined : t(M.unavailable, { time: hit.t.toFixed(3) })}
        onClick={() => { r.seek(hit.t, hit.t < h.end); focus(controller, hit) }}>{t(M.review)}</button>
      <button onClick={() => { r.leave(); void controller.stepBy({ steps: 1 }) }}>{t(M.step)}</button>
      <button onClick={() => { r.leave(); controller.setPaused(false) }}>{t(M.resume)}</button>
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
    if (!h.count) return ''
    const available = log.shown().reduce((n, f) => n + Number(f.t <= h.end), 0)
    return h.start + '/' + log.markers.reduce((n, m) => n + Number(m.hit.t <= h.end), available)
  })
  const count = log.activeCount
  const [target, setTarget] = useState<{ rule: EventMatch; x: number; y: number } | null>(null)
  const breaks = useRef<HTMLButtonElement>(null)
  const settingsId = useId()
  const [initial, setInitial] = useState<BreakpointTarget>()
  const pending = log.breakpointTarget
  useLayoutEffect(() => {
    if (!pending) return
    log.breakpointTarget = undefined
    setInitial(pending)
    document.getElementById(settingsId)?.showPopover()
  }, [pending, settingsId, log])
  const ignoredButton = useRef<HTMLButtonElement>(null)
  const ignoredId = useId()
  const rules = log.ignored
  const pause = log.pause
  const parts = store.getState().scene.parts
  const names = partNames(parts)
  const nameOf = (id: string) => names.get(id) || id
  const search = query.trim().toLowerCase()
  const triggered = new Map<number, boolean>()
  const logged = new Set<BreakpointHit>()
  for (const { hit, logOnly } of log.markers) {
    if ('id' in hit) triggered.set(hit.id, !!logOnly)
    else if (logOnly) logged.add(hit)
  }
  // Repeated hits on the same PLC keys share one wiring lookup.
  const wired = new Map<string, string[]>()
  function targets(hit: BreakpointHit) {
    if (hit.kind === 'zone') return names.has(hit.part) ? [hit.part] : []
    const keys = hit.kind === 'condition' ? conditionKeys(hit.rule.test) : hit.kind === 'variable' ? [hit.variable] : []
    if (!keys.length) return []
    const key = JSON.stringify(keys)
    let ids = wired.get(key)
    if (!ids) {
      ids = hitParts(hit, parts, controller.plcAliases)
      wired.set(key, ids)
    }
    return ids
  }
  const hits = log.standaloneHits().map((hit, index) => {
    const part = hit.kind === 'zone' ? hit.part : undefined
    const cargo = hit.kind === 'zone' ? hit.cargo : undefined
    const message = hit.kind === 'condition' ? hit.rule.name || conditionLabel(hit.rule)
      : hit.kind === 'variable' ? t(M.changed, { key: hit.variable, before: String(hit.before), after: String(hit.after), time: hit.t.toFixed(3) })
        : t(hit.exit ? M.exit : M.zone, { area: hit.link })
    return { kind: 'breakpoint' as const, id: `hit-${index}`, t: hit.t, part, cargo, message, hit }
  })
  const rows = [...log.shown(), ...hits].filter(f => {
    if (kind === 'breakpoint' ? f.kind !== 'breakpoint' && !triggered.has(f.id) : kind && kind !== f.kind) return false
    if (!search) return true
    if (search.startsWith('#')) return f.cargo !== undefined && String(f.cargo) === search.slice(1)
    const details = f.kind === 'breakpoint' ? [f.message, ...targets(f.hit).map(nameOf)] : [f.cargoPart, f.cargoName]
    return [f.part, f.part && names.get(f.part), ...details, f.cargo].some(v => v != null && String(v).toLowerCase().includes(search))
  }).reverse()
  if (hits.length) rows.sort((a, b) => b.t - a.t)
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
        <option value="breakpoint">{t(M.fired)}</option>
        {FLOW_FACT_KINDS.map(k => <option key={k} value={k}>{t(M[k])}</option>)}
      </select>
      <input type="search" aria-label={t(M.search)} placeholder={t(M.search)} value={query} onChange={e => setQuery(e.target.value)} />
      <span className="event-total">{t(M.total, { count: rows.length })}</span>
      <button ref={breaks} onClick={() => setInitial(undefined)} popoverTarget={settingsId} className="event-breaks" data-armed={count > 0}>
        <PauseIcon />{t(M.breaks)} {count > 0 && <span>{count}</span>}
      </button>
      {!!rules?.length && <button ref={ignoredButton} popoverTarget={ignoredId} title={t(M.manage)}
        className="event-ignored">{t(M.ignoreRules, { count: rules.length })}</button>}
      <button disabled={!rows.length} onClick={download} aria-label={t(M.export)} title={t(M.export)}><ExportIcon /></button>
    </div>
    <Flyout id={settingsId} anchor={breaks} label={t(M.breaks)}>
      {close => <BreakpointSettings initial={initial} controller={controller} close={close} />}
    </Flyout>
    {!!rules?.length && <Flyout id={ignoredId} anchor={ignoredButton} label={t(M.manage)}>
      {close => <IgnoredSettings controller={controller} close={close} />}
    </Flyout>}
    {target && <RepeatMenu controller={controller} target={target} close={() => setTarget(null)}
      manage={() => ignoredButton.current?.click()} />}
    {pause && <PauseBanner controller={controller} pause={pause} />}
    <div className="event-scroll">
      {log.overflow > 0 && <span>{t(M.omitted, { count: log.overflow })}</span>}
      {!rows.length && (!pause || !!kind || !!search) && <div className="event-empty">
        {kind || search ? <>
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
      {rows.map(f => {
        const after = f.kind === 'breakpoint' ? undefined : interventions.before(f)
        const event = f.kind === 'breakpoint' ? f.hit : f
        const current = event === pause?.hit || ('id' in event && pause && 'id' in pause.hit && event.id === pause.hit.id)
        const ids = f.kind === 'breakpoint' ? targets(f.hit) : []
        const components = ids.map(nameOf).join(', ')
        const cells = f.kind === 'breakpoint' && <>
          <time>{f.t.toFixed(3)} {'s' /* i18n-ok: unit */}</time>
          <strong data-kind="breakpoint" data-log={logged.has(event)}>{t(logged.has(event) ? M.logged : M.fired)}</strong>
          <span>{components || f.part}</span>
          <span>{f.cargo !== undefined && `#${f.cargo}`}</span>
          <span>{f.message}{event.kind === 'condition' && 'key' in event.rule.test &&
            <small className="event-muted">{t(M.changed, { key: event.rule.test.key, before: String(event.before), after: String(event.after), time: event.t.toFixed(3) })}</small>}
            {event.kind === 'condition' && event.values?.map(([key, v]) =>
            <small className="event-muted" key={key}>{t(M.value, { key, value: String(v) })}</small>)}</span>
        </>
        return <div key={f.id} className="event-entry" aria-current={current || undefined}>
        {f.kind === 'breakpoint' ? ids.length
          ? <button className="event-row" title={t(ids.length > 1 ? M.focusMany : M.locate)}
              onClick={() => { store.selectMany(ids); controller.view.focusOn(ids) }}>{cells}</button>
          : <div className="event-row">{cells}</div>
        : <button className="event-row" title={t(M.focus)} onClick={() => focus(controller, f)}
        onContextMenu={e => {
          e.preventDefault()
          e.stopPropagation()
          // the context-menu key reports no pointer position: open by the row instead of the window's corner
          const at = e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : below(e.currentTarget)
          setTarget({ rule: { kind: f.kind, part: f.part, link: f.link }, ...at })
        }}>
        <time>{f.t.toFixed(3)} {'s' /* i18n-ok: unit */}</time>
        <strong data-kind={f.kind}>{t(M[f.kind])}
          {triggered.has(f.id) && <small className="event-after">{t(triggered.get(f.id) ? M.logged : M.fired)}</small>}
          {log.showIgnored && ignoredEvent(rules, f) && <small className="event-muted">{t(M.ignored)}</small>}
        </strong>
        <span title={f.part}>{f.part ? (names.get(f.part) || f.part) : ''}</span>
        <span>{f.cargoName}{f.cargo !== undefined && <span className={f.cargoName ? 'event-product-id' : undefined}>#{f.cargo}</span>}</span>
        <span>{f.message}{after && <small className="event-after">{afterLabel(after, nameOf)}</small>}</span>
        </button>}
        {h.count > 0 && <button className="event-replay"
          disabled={f.t < h.start || f.t > h.end || store.getState().liveFollowing}
          aria-label={t(M.replay, { time: f.t.toFixed(3) })}
          title={t(f.t < h.start || f.t > h.end ? M.unavailable : M.replay, { time: f.t.toFixed(3) })}
          onClick={() => { r.seek(f.t); focus(controller, event) }}><ReplayIcon /></button>}
        {f.kind !== 'breakpoint' && <button className="event-more" aria-label={t(M.actions)} title={t(M.actions)} aria-haspopup="menu"
          onClick={e => setTarget({ rule: { kind: f.kind, part: f.part, link: f.link }, ...below(e.currentTarget) })}>
          <OverflowIcon />
        </button>}
      </div> })}
    </div>
  </section>
}
