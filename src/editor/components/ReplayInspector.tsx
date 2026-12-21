import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { defineMessages, t } from '../../core/i18n'
import { partBoundTags } from '../../core/io/controllerTag'
import type { CheckpointIssue } from '../../sim/checkpointIssue'
import type { EditorController } from '../controller'
import type { RunRecording } from '../controller/recording'
import { replayCutLabel } from '../interventionLabel'
import { onWatchListChange, readWatchList, tabWatchListKey } from '../program/plcWatchList'

const M = defineMessages('replayInspector', {
  inspect: 'Inspect simulation step', checking: 'Checking…', sample: 'Sample', verified: 'Step {step}',
  time: '{time} s', close: 'Close step inspector', updating: 'Updating step…',
  checkingHint: 'Reconstructing the nearest physics step against the recording.',
  unavailable: 'Exact step unavailable here. Showing recorded Watch values.',
  unavailableEmpty: 'Exact step unavailable here. No Watch values were recorded.',
  mismatch: 'The simulation differed from the recording at the {time} s checkpoint. Showing recorded values.',
  stepTitle: 'Step {step}', branch: 'Branch', branchStep: 'Branch · Step {step}', fork: 'Create branch',
  forkNote: 'Test changes from this step without altering the run.',
  forkHint: 'Continue in a separate simulation. Original run stays unchanged; later recorded inputs and external connections are excluded.',
  earlier: 'Previous physics step', later: 'Next physics step',
  branchHint: 'Branched at {time} s. Seeking or leaving replay discards this branch.',
  back: 'Back to recording', play: 'Play branch', pause: 'Pause branch', advance: 'Step',
  plc: 'Branch program', apply: 'Apply to branch', accepted: 'The branch is running this program.',
  rejected: 'This edit could not be applied. Keep the same I/O and variable layout.',
  failed: 'The branch stopped. Seek to an exact step to try again.',
  variable: 'Variable', recorded: 'Sample', value: 'Value', empty: 'No PLC values at this step.',
  pin: 'Pin', pinTitle: 'Pin these values to compare with another step',
  clear: 'Clear comparison', pinned: 'Step {step}', pinnedChip: 'Pinned #{step}', jumpPinned: 'Jump back to step {step}',
  filter: 'Filter variables…', filterLabel: 'Filter variables',
  all: 'All ({count})', recent: 'Recent ({count})', recentTitle: 'Signals that changed in the last 2 s',
  selected: 'Selected ({count})', selectedTitle: 'Tags bound to {name}', selectedMany: '{count} selected parts',
  watched: 'Watched ({count})', watchedTitle: 'Variables in your Watch list',
  changedOnly: 'Changed ({count})',
  noMatch: 'No matching variables.',
  noChanges: 'No variables changed since step {step}.',
  programHint: 'Edits affect only the branch. Pause it to change the program.',
  showAll: 'Show all {total} variables',
})

const fallbackMessages = defineMessages('replayFallback', {
  script: 'Rewinding requires input replay because part {part} keeps private script state.',
  device: 'Rewinding requires input replay because device {part} cannot be copied.',
  plan: 'Rewinding requires input replay until the device layout is ready.',
  grip: 'Rewinding requires input replay because the gripper holds an object outside this assembly.',
  parcel: 'Rewinding requires input replay while deformable parcels are present.',
  region: 'Rewinding requires input replay because cargo spans multiple physics regions.',
  pilot: 'Rewinding requires input replay while the operator is in the scene.',
  controller: 'Rewinding requires input replay because the controller state cannot be copied.',
  input: 'Rewinding requires input replay after the {command} command.',
  layout: 'Rewinding requires input replay because the current physics layout cannot be copied.',
  solver: 'This physics solver uses input replay for rewinding.',
  recording: 'Rewinding requires input replay because the local recording is incomplete.',
  verification: 'The saved step could not be verified. The simulation replayed inputs from the start.',
} satisfies Record<CheckpointIssue['reason'], string>)

type Scope = 'all' | 'recent' | 'selected' | 'watched' | 'changed'
const PAGE_LIMIT = 250

function valueKind(v: unknown): 'true' | 'false' | 'empty' | 'value' {
  if (v === undefined || v === null) return 'empty'
  if (v === true) return 'true'
  if (v === false) return 'false'
  return 'value'
}

function formatValue(v: unknown): string {
  return v === undefined || v === null ? '—' : String(v)
}

function Chevron({ back }: { back?: boolean }) {
  return <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <path d={back ? 'M10 3.5 5.5 8 10 12.5' : 'M6 3.5 10.5 8 6 12.5'} />
  </svg>
}

function CloseIcon() {
  return <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
    <path d="M2.5 2.5l7 7M9.5 2.5l-7 7" />
  </svg>
}

/** Match PLC variable names against a set of upper-case target names, allowing instance-scoped suffixes and struct prefixes. */
function matchNames(names: readonly string[], targets: ReadonlySet<string>): Set<string> {
  const out = new Set<string>()
  if (!targets.size || !names.length) return out
  for (const name of names) {
    const upper = name.toUpperCase()
    if (targets.has(upper)) {
      out.add(name)
      continue
    }
    const dot = upper.lastIndexOf('.')
    if (dot >= 0 && targets.has(upper.slice(dot + 1))) {
      out.add(name)
      continue
    }
    for (const target of targets) {
      if (upper.length > target.length && upper.startsWith(target)) {
        const next = upper[target.length]
        if (next === '.' || next === '[') {
          out.add(name)
          break
        }
      }
    }
  }
  return out
}

export function ReplayInspector({ controller }: { controller: EditorController }) {
  const r = controller.recording
  const id = useId()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [pinned, setPinned] = useState<{ step: number; time: number; values: Record<string, number | string | boolean | null> }>()
  const [filter, setFilter] = useState('')
  const [scope, setScope] = useState<Scope>('all')
  const [showAll, setShowAll] = useState(false)
  const [watchRev, setWatchRev] = useState(0)
  // Keep the previous step's variable list dimmed during a 120ms seek check so stepping or scrubbing keeps height and scroll position steady.
  const [staleValues, setStaleValues] = useState<Record<string, number | string | boolean | null>>()
  const [staleStep, setStaleStep] = useState<number>()

  useEffect(() => onWatchListChange(() => setWatchRev(v => v + 1)), [])

  const selectedIds = useSyncExternalStore(controller.store.subscribe, () => controller.store.getState().selectedIds)
  const parts = useSyncExternalStore(controller.store.subscribe, () => controller.store.getState().scene.parts)
  const projectName = useSyncExternalStore(controller.store.subscribe, () => controller.store.getState().projectName)
  const collab = useSyncExternalStore(controller.store.subscribe, () => controller.store.getState().collab)

  const review = r.review
  const { branch, state, busy } = review
  const inspectState = branch ? 'branch' : review.checking ? 'checking' : review.verified ? 'verified' : 'sample'
  const label = branch ? t(M.branch) : review.checking ? t(M.checking)
    : state ? t(M.verified, { step: state.step }) : t(M.sample)

  const exactValues = branch?.watch ?? review.variables
  useEffect(() => {
    if (exactValues && state) {
      setStaleValues(exactValues)
      setStaleStep(state.step)
    } else if (!review.checking) {
      setStaleValues(undefined)
      setStaleStep(undefined)
    }
  }, [exactValues, state, review.checking])
  const sampleWatch = open ? (branch ? r.history.sample(r.time)?.watch : r.preview?.watch) : undefined
  const sampleKeys = useMemo(() => (sampleWatch ? Object.keys(sampleWatch) : []), [sampleWatch])
  const heldValues = review.checking ? staleValues : undefined
  const cut = controller.sim.replayCut
  const why = review.reason ?? (cut && r.time > cut.t ? replayCutLabel(cut).reason : undefined)
  const sampleOnly = !exactValues && !heldValues && sampleKeys.length > 0
  const values = exactValues ?? heldValues ?? (sampleOnly ? sampleWatch : undefined)
  const names = useMemo(() => (open && values ? Object.keys(values) : []), [open, values])
  const currentTime = branch ? branch.step / review.hz : state ? state.time : r.cursor

  const watchedTargets = useMemo(() => {
    void watchRev
    const targets = new Set<string>()
    if (!open) return targets
    for (const name of readWatchList(tabWatchListKey(projectName, collab), projectName)) targets.add(name.toUpperCase())
    for (const name of r.info().watch) targets.add(name.toUpperCase())
    for (const name of sampleKeys) targets.add(name.toUpperCase())
    return targets
  }, [open, projectName, collab, watchRev, r, sampleKeys])
  const watchedMatched = useMemo(() => matchNames(names, watchedTargets), [names, watchedTargets])

  const { selectedTargets, selectedLabel } = useMemo(() => {
    const targets = new Set<string>()
    if (!open || !selectedIds.length) return { selectedTargets: targets, selectedLabel: '' }
    const chosen = new Set(selectedIds)
    // Include child parts so selecting a group or assembly surfaces its attached sensors and actuators.
    let grew = true
    while (grew) {
      grew = false
      for (const p of parts) {
        if (p.parent && chosen.has(p.parent) && !chosen.has(p.id)) {
          chosen.add(p.id)
          grew = true
        }
      }
    }
    for (const p of parts) {
      if (!chosen.has(p.id)) continue
      for (const tag of partBoundTags(p)) targets.add(tag.toUpperCase())
      for (const tag of Object.keys(r.tags.partTagsAt(p.id, currentTime))) targets.add(tag.toUpperCase())
    }
    const first = selectedIds.length === 1 ? parts.find(p => p.id === selectedIds[0]) : undefined
    const name = first ? (first.name || first.id) : t(M.selectedMany, { count: selectedIds.length })
    return { selectedTargets: targets, selectedLabel: name }
  }, [open, selectedIds, parts, r.tags, currentTime])
  const selectedMatched = useMemo(() => matchNames(names, selectedTargets), [names, selectedTargets])

  // Tags that changed in the 2 s window ending at the current cursor, ordered most-recent first when filtered.
  const recentOrder = useMemo(() => {
    const order = new Map<string, number>()
    if (!open || pinned || branch || !r.tags.count || !names.length) return order
    const from = Math.max(r.history.start, currentTime - 2)
    const { changes } = r.tags.clip(from, currentTime)
    if (!changes.length) return order
    const latest = new Map<string, number>()
    for (const c of changes) {
      const upper = c.tag.toUpperCase()
      const prev = latest.get(upper)
      if (prev === undefined || c.t > prev) latest.set(upper, c.t)
    }
    for (const name of names) {
      const upper = name.toUpperCase()
      const direct = latest.get(upper)
      if (direct !== undefined) {
        order.set(name, direct)
        continue
      }
      const dot = upper.lastIndexOf('.')
      if (dot >= 0) {
        const suffix = latest.get(upper.slice(dot + 1))
        if (suffix !== undefined) order.set(name, suffix)
      }
    }
    return order
  }, [open, pinned, branch, r.tags, r.history.start, currentTime, names])

  const recorded = pinned?.values ?? (!sampleOnly ? sampleWatch : undefined)
  const showCompare = Boolean(pinned) || (recorded != null && names.some(name => recorded[name] !== undefined))
  const changedCount = useMemo(
    () => (pinned ? names.reduce((n, name) => n + (Object.is(pinned.values[name], values?.[name]) ? 0 : 1), 0) : 0),
    [pinned, names, values],
  )

  const activeScope: Scope =
    scope === 'changed' && !pinned ? 'all'
      : scope === 'recent' && (pinned || branch || recentOrder.size === 0) ? 'all'
        : scope === 'selected' && selectedMatched.size === 0 ? 'all'
          : scope === 'watched' && watchedMatched.size === 0 ? 'all'
            : scope

  const query = filter.trim().toLowerCase()
  const visible = useMemo(() => {
    const list = names.filter(name => {
      if (query && !name.toLowerCase().includes(query)) return false
      if (activeScope === 'changed' && pinned && Object.is(pinned.values[name], values?.[name])) return false
      if (activeScope === 'recent' && !recentOrder.has(name)) return false
      if (activeScope === 'selected' && !selectedMatched.has(name)) return false
      if (activeScope === 'watched' && !watchedMatched.has(name)) return false
      return true
    })
    if (activeScope === 'recent') list.sort((a, b) => (recentOrder.get(b) ?? 0) - (recentOrder.get(a) ?? 0))
    return list
  }, [names, query, activeScope, pinned, values, recentOrder, selectedMatched, watchedMatched])

  const hasFilters = Boolean(pinned) || recentOrder.size > 0 || selectedMatched.size > 0 || watchedMatched.size > 0
  const displayed = showAll ? visible : visible.slice(0, PAGE_LIMIT)
  const canPin = Boolean(exactValues && state && !busy && !r.playing)

  const headerTitle = branch ? t(M.branchStep, { step: branch.step })
    : state ? t(M.stepTitle, { step: state.step })
      : review.checking ? t(M.checking) : t(M.sample)

  const closePanel = () => {
    const hadFocus = panelRef.current?.contains(document.activeElement)
    panelRef.current?.hidePopover()
    if (hadFocus) triggerRef.current?.focus()
  }

  return <>
    <button ref={triggerRef} className="rec-inspect" data-state={inspectState} data-verified={review.verified} data-branch={!!branch}
      aria-expanded={open} aria-controls={id} title={t(M.inspect)} aria-label={t(M.inspect)}
      onClick={() => (open ? closePanel() : panelRef.current?.showPopover())}>
      <span className="rec-inspect-dot" aria-hidden="true" />
      <span className="rec-inspect-label">{label}</span>
      <svg className="rec-inspect-caret" width="9" height="5" viewBox="0 0 10 6" aria-hidden="true">
        <path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
    <div ref={panelRef} className="rec-details rec-inspector" popover="manual" id={id} role="dialog" aria-label={t(M.inspect)}
      onToggle={e => {
        const visible = e.currentTarget.matches(':popover-open')
        setOpen(visible)
        if (!visible && e.currentTarget.contains(document.activeElement)) triggerRef.current?.focus()
      }}
      onKeyDown={e => {
        if (e.key === 'Escape' && !(e.target instanceof HTMLInputElement && e.target.value)) {
          e.preventDefault()
          e.stopPropagation()
          e.nativeEvent.stopPropagation()
          closePanel()
        }
      }}>
      <header className="rec-ins-head" data-state={inspectState} data-branch={!!branch}>
        <div className="rec-ins-title">
          <span className="rec-ins-dot" aria-hidden="true" />
          <strong>{headerTitle}</strong>
          <time>{t(M.time, { time: currentTime.toFixed(3) })}</time>
        </div>
        <div className="rec-ins-head-actions">
          {((state && !branch) || (review.checking && staleStep !== undefined)) && !review.failed && <div className="rec-ins-stepper">
            <button disabled={busy || review.checking || !state || (state.step - 1) / review.hz < r.history.start}
              title={t(M.earlier)} aria-label={t(M.earlier)}
              onClick={() => state && r.seek((state.step - 1) / review.hz)}><Chevron back /></button>
            <button disabled={busy || review.checking || !state || (state.step + 1) / review.hz > r.history.end}
              title={t(M.later)} aria-label={t(M.later)}
              onClick={() => state && r.seek((state.step + 1) / review.hz)}><Chevron /></button>
          </div>}
          <button className="rec-ins-close" title={t(M.close)} aria-label={t(M.close)}
            onClick={closePanel}><CloseIcon /></button>
        </div>
      </header>

      {review.failed && <p className="rec-ins-alert" role="alert">{t(M.failed)}</p>}
      {!review.checking && !state && !review.failed && <p className="rec-ins-note">
        {review.divergedBy !== undefined ? t(M.mismatch, { time: review.divergedBy.toFixed(3) })
          : sampleOnly ? t(M.unavailable) : t(M.unavailableEmpty)}
        {why && <> {why}</>}
      </p>}
      {state && !branch && !review.failed && review.fallback && <p className="rec-ins-note">{t(fallbackMessages[review.fallback.reason], {
        part: review.fallback.partId ?? '', command: review.fallback.input ?? '',
      })}</p>}

      {state && !review.failed && branch && <>
        <div className="rec-ins-branch" data-active="true">
          <p>{t(M.branchHint, { time: state.time.toFixed(3) })}</p>
          <div className="rec-actions">
            <button className={r.playing ? undefined : 'rec-ins-primary'} onClick={() => r.togglePlayback()}>{t(r.playing ? M.pause : M.play)}</button>
            <button disabled={busy || r.playing} onClick={() => review.step()}>{t(M.advance)}</button>
            <button onClick={() => r.seek(state.time)}>{t(M.back)}</button>
          </div>
        </div>
        {review.source !== undefined && <BranchProgram key={state.step} recording={r} source={review.source} />}
      </>}

      {(names.length > 0 || review.checking) ? <section className="rec-ins-vars" data-checking={review.checking || undefined}>
        <div className="rec-ins-bar">
          <input type="search" value={filter} onChange={e => { setFilter(e.target.value); setShowAll(false) }}
            placeholder={t(M.filter)} aria-label={t(M.filterLabel)} />
          {pinned ? <div className="rec-ins-pinned">
            <button className="rec-ins-chip" title={t(M.jumpPinned, { step: pinned.step })}
              onClick={() => r.seek(pinned.time)}>{t(M.pinnedChip, { step: pinned.step })}</button>
            <button className="rec-ins-chip rec-ins-unpin" title={t(M.clear)} aria-label={t(M.clear)}
              onClick={() => { setPinned(undefined); if (scope === 'changed') setScope('all') }}>×</button>
          </div> : <button disabled={!canPin} title={t(M.pinTitle)}
            onClick={() => setPinned({ step: branch?.step ?? state!.step, time: currentTime, values: exactValues! })}>{t(M.pin)}</button>}
        </div>
        {hasFilters && <div className="rec-ins-filters" role="group" aria-label={t(M.filterLabel)}>
          <button className="rec-ins-chip" aria-pressed={activeScope === 'all'}
            onClick={() => { setScope('all'); setShowAll(false) }}>{t(M.all, { count: names.length })}</button>
          {pinned && <button className="rec-ins-chip" aria-pressed={activeScope === 'changed'}
            onClick={() => { setScope('changed'); setShowAll(false) }}>{t(M.changedOnly, { count: changedCount })}</button>}
          {!pinned && !branch && recentOrder.size > 0 && <button className="rec-ins-chip" aria-pressed={activeScope === 'recent'}
            title={t(M.recentTitle)} onClick={() => { setScope('recent'); setShowAll(false) }}>{t(M.recent, { count: recentOrder.size })}</button>}
          {selectedMatched.size > 0 && <button className="rec-ins-chip" aria-pressed={activeScope === 'selected'}
            title={t(M.selectedTitle, { name: selectedLabel })} onClick={() => { setScope('selected'); setShowAll(false) }}>{t(M.selected, { count: selectedMatched.size })}</button>}
          {watchedMatched.size > 0 && <button className="rec-ins-chip" aria-pressed={activeScope === 'watched'}
            title={t(M.watchedTitle)} onClick={() => { setScope('watched'); setShowAll(false) }}>{t(M.watched, { count: watchedMatched.size })}</button>}
        </div>}
        {names.length > 0 ? (visible.length > 0 ? <div className="rec-ins-table-wrap">
          <table className="rec-ins-table">
            <thead><tr>
              <th>{t(M.variable)}</th>
              {showCompare && <th className="rec-ins-num">{pinned ? t(M.pinned, { step: pinned.step }) : t(M.recorded)}</th>}
              <th className="rec-ins-num">{t(branch ? M.branch : sampleOnly ? M.recorded : M.value)}</th>
            </tr></thead>
            <tbody>{displayed.map(name => {
              const current = values?.[name]
              const prev = recorded?.[name]
              const changed = Boolean(pinned) && !Object.is(prev, current)
              return <tr key={name} data-changed={changed}>
                <td className="rec-ins-name" title={name}>{name}</td>
                {showCompare && <td className="rec-ins-val" data-val={valueKind(prev)}>{formatValue(prev)}</td>}
                <td className="rec-ins-val" data-val={valueKind(current)} data-changed={changed}>{formatValue(current)}</td>
              </tr>
            })}</tbody>
          </table>
        </div> : <p className="rec-ins-empty">{pinned && activeScope === 'changed' && !query ? t(M.noChanges, { step: pinned.step }) : t(M.noMatch)}</p>)
          : <p className="rec-ins-empty" title={t(M.checkingHint)}>{t(M.updating)}</p>}
        {!showAll && visible.length > PAGE_LIMIT && <button className="rec-ins-more-btn" onClick={() => setShowAll(true)}>
          {t(M.showAll, { total: visible.length })}
        </button>}
      </section> : (state && !review.failed ? <p className="rec-ins-empty">{t(M.empty)}</p> : null)}

      {((state && !branch) || (review.checking && staleStep !== undefined)) && !review.failed && <footer className="rec-ins-foot">
        <span>{t(M.forkNote)}</span>
        <button disabled={busy || review.checking || !state} title={t(M.forkHint)} onClick={() => review.fork()}>{t(M.fork)}</button>
      </footer>}
    </div>
  </>
}

function BranchProgram({ recording: r, source }: { recording: RunRecording; source: string }) {
  const [text, setText] = useState(source)
  const [submitted, setSubmitted] = useState(false)
  return <details>
    <summary>{t(M.plc)}</summary>
    <p>{t(M.programHint)}</p>
    <textarea aria-label={t(M.plc)} spellCheck={false} rows={10} value={text}
      disabled={r.playing || r.review.busy} onChange={e => { setSubmitted(false); setText(e.target.value) }} />
    <button disabled={r.playing || r.review.busy || source === text}
      onClick={() => { setSubmitted(true); r.review.edit(text) }}>{t(M.apply)}</button>
    {submitted && !r.review.busy && <p role="status">{t(r.review.rejected ? M.rejected : M.accepted)}</p>}
  </details>
}
