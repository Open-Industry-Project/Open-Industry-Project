import { useId, useMemo, useState, type ReactElement } from 'react'
import { defineMessages, t } from '../../../core/i18n'
import {
  SFC_QUALIFIERS, checkSfcDuration, checkSfcFragment, isTimedQualifier, stepPropertyRefs,
  type SfcAction, type SfcAssociation, type SfcQualifier, type SfcSection, type SfcStep, type SfcTransition,
} from '../../../plc/sfc/sfc'
import { DiagramForm } from './DiagramForm'
import type { DiagramProps } from './DiagramView'
import { durationOptions, moveTransition, removeElement, writeAction, writeStep, writeTransition, type ActionLink } from './diagramEdits'

const M = defineMessages('sfcView', {
  addStep: '+ Step',
  addAction: '+ Action',
  addTransition: '+ Transition',
  step: 'Step',
  action: 'Action',
  transition: 'Transition',
  name: 'Name',
  initial: 'Initial step',
  onlyInitial: 'Make this the only initial step',
  lastInitial: 'Choose another initial step before clearing this one.',
  active: 'Active',
  running: 'Running',
  elapsed: '{ms} ms',
  waiting: 'Not met',
  taken: 'Taken',
  from: 'From',
  to: 'To',
  guard: 'Condition',
  body: 'Structured Text',
  actions: 'Actions',
  unassigned: 'Unassigned actions',
  choose: 'Choose the actions and when they run.',
  qualifier: 'Qualifier for {name}',
  duration: 'Duration for {name}',
  durationHint: 'Enter a TIME value such as T#1s or a TIME variable. The step reads the duration on entry.',
  mode: '{code} · {description}',
  N: 'While active',
  S: 'Store',
  R: 'Reset',
  L: 'Limit time while active',
  D: 'Delay while active',
  SD: 'Store, then delay',
  DS: 'Delay, then store',
  SL: 'Store with time limit',
  P: 'On entry',
  P1: 'On entry',
  P0: 'On exit',
  referenced: 'Remove the links to this item before deleting it.',
  first: 'Test this condition earlier',
  later: 'Test this condition later',
  order: 'Priority {number}',
  priority: 'For transitions that share a source step, the first true condition wins in numbered order.',
  parallel: 'All selected source steps must be active. The destination steps start together.',
  endpoints: 'Select at least one source and one destination.',
  duplicate: 'That name is in use.',
})

type Selection = { kind: 'step'; old?: SfcStep } | { kind: 'action'; old?: SfcAction } | { kind: 'transition'; old?: SfcTransition }
type Props = DiagramProps & { chart: SfcSection }
const key = (name: string): string => name.toUpperCase()
const uses = (s: SfcStep, action: string): boolean => s.actions.some((a) => key(a) === key(action))

function Endpoints({ steps, side, names, change }: {
  steps: SfcStep[]
  side: 'from' | 'to'
  names: string[]
  change: (names: string[]) => void
}): ReactElement {
  return <fieldset className="sfc-endpoints" data-testid={`sfc-${side}`}>
    <legend>{t(M[side])}</legend>
    {steps.map(({ name }) => {
      const checked = names.some((n) => key(n) === key(name))
      return <label key={name} className="diagram-check">
        <input type="checkbox" value={name} checked={checked} onChange={() =>
          change(checked ? names.filter((n) => key(n) !== key(name)) : [...names, name])} />
        {name}
      </label>
    })}
  </fieldset>
}

function Association({ name, link, times, change }: { name: string; link?: ActionLink; times: string; change: (next?: ActionLink) => void }): ReactElement {
  return <div className="sfc-link">
    <label className="diagram-check">
      <input type="checkbox" checked={!!link} value={name}
        onChange={(e) => change(e.target.checked ? { name, qualifier: 'N' } : undefined)} />
      {name}
    </label>
    {link && <>
      <select aria-label={t(M.qualifier, { name })} data-testid="sfc-qualifier" value={link.qualifier} onChange={(e) => {
        const qualifier = e.target.value as SfcQualifier
        change({ name, qualifier, duration: isTimedQualifier(qualifier) ? link.duration ?? 'T#1s' : undefined })
      }}>
        {SFC_QUALIFIERS.map((q) => <option key={q} value={q}>{t(M.mode, { code: q, description: t(M[q]) })}</option>)}
      </select>
      {isTimedQualifier(link.qualifier) && <input type="text" list={times} required data-testid="sfc-duration" spellCheck={false} title={t(M.durationHint)}
        aria-label={t(M.duration, { name })} value={link.duration ?? ''} onChange={(e) => change({ ...link, duration: e.target.value })} />}
    </>}
  </div>
}

function Properties({ chart, source, edit, selection, close }: Props & { selection: Selection; close: () => void }): ReactElement {
  const step = selection.kind === 'step' ? selection.old : undefined
  const action = selection.kind === 'action' ? selection.old : undefined
  const transition = selection.kind === 'transition' ? selection.old : undefined
  const [name, setName] = useState(step?.name ?? action?.name ?? '')
  const [initial, setInitial] = useState(!!step?.initial)
  const [onlyInitial, setOnlyInitial] = useState(false)
  const lastInitial = !!step?.initial && !chart.steps.some((s) => s !== step && s.initial)
  const times = useId()
  const durations = useMemo(() => selection.kind === 'step' ? durationOptions(source, chart.pou) : [], [source, chart.pou, selection.kind])
  const [actions, setActions] = useState(() => new Map<string, ActionLink>(step?.associations.map((a) => [key(a.name), a])))
  const [body, setBody] = useState(action?.body ?? '')
  const [guard, setGuard] = useState(transition?.guard ?? '')
  const [from, setFrom] = useState(() => transition?.sources.map((s) => s.name) ?? [chart.steps[0]!.name])
  const [to, setTo] = useState(() => transition?.destinations.map((s) => s.name) ?? [(chart.steps[1] ?? chart.steps[0])!.name])
  const [error, setError] = useState('')
  const used = useMemo(() => {
    if (action) return chart.steps.some((s) => uses(s, action.name))
    if (!step) return false
    const refers = (ref: { name: string }): boolean => key(ref.name) === key(step.name)
    return chart.transitions.some((tr) => tr.sources.some(refers) || tr.destinations.some(refers)) || stepPropertyRefs(chart, source).some(refers)
  }, [source, chart, step, action])
  const duplicate = (selection.kind === 'step' ? chart.steps : chart.actions).some((item) => item !== selection.old && key(item.name) === key(name.trim()))
  const old = selection.old
  const submit = (): void => {
    try {
      if (selection.kind === 'transition') checkSfcFragment(guard, 'guard')
      else if (selection.kind === 'action') checkSfcFragment(body, 'action')
      else for (const a of actions.values()) if (isTimedQualifier(a.qualifier)) checkSfcDuration(a.duration ?? '')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      return
    }
    let next: string
    if (selection.kind === 'step') {
      next = writeStep(source, chart, step, name.trim(), initial, [...actions.values()], onlyInitial)
    } else if (selection.kind === 'action') next = writeAction(source, chart, action, name.trim(), body.trim())
    else next = writeTransition(source, chart, transition, from, to, guard.trim())
    if (edit(next)) close()
  }

  return (
    <DiagramForm title={t(M[selection.kind])} submit={submit} cancel={close}
      problem={duplicate ? t(M.duplicate) : from.length === 0 || to.length === 0 ? t(M.endpoints) : error}
      remove={old && !used && !lastInitial ? () => edit(removeElement(source, old)) : undefined}>
      {selection.kind === 'transition' ? <>
        <label className="wide">{t(M.guard)}<textarea autoFocus required rows={2} value={guard} onChange={(e) => { setGuard(e.target.value); setError('') }} spellCheck={false} /></label>
        <div className="diagram-pins wide">
          <Endpoints steps={chart.steps} side="from" names={from} change={setFrom} />
          <Endpoints steps={chart.steps} side="to" names={to} change={setTo} />
        </div>
        <span className="wide ld-dim">{t(M.parallel)} {t(M.priority)}</span>
      </> : <>
        <label>{t(M.name)}<input autoFocus required pattern="[a-zA-Z_][a-zA-Z0-9_]*" value={name} onChange={(e) => setName(e.target.value)} spellCheck={false} /></label>
        {selection.kind === 'step' ? <>
          <label className="diagram-check" title={lastInitial ? t(M.lastInitial) : undefined}>
            <input type="checkbox" data-testid="sfc-initial" checked={initial} disabled={lastInitial}
              onChange={(e) => { setInitial(e.target.checked); setOnlyInitial(false) }} />
            {t(M.initial)}
          </label>
          {initial && !lastInitial && <label className="diagram-check">
            <input type="checkbox" data-testid="sfc-only-initial" checked={onlyInitial} onChange={(e) => setOnlyInitial(e.target.checked)} />
            {t(M.onlyInitial)}
          </label>}
          {chart.actions.length > 0 && <>
            <span className="wide ld-dim">{t(M.choose)}</span>
            <div className="wide">{chart.actions.map((a) =>
              <Association key={a.name} name={a.name} link={actions.get(key(a.name))} times={times} change={(value) => {
                const selected = new Map(actions)
                if (value) selected.set(key(a.name), value)
                else selected.delete(key(a.name))
                setActions(selected)
                setError('')
              }} />
            )}</div>
            <datalist id={times} data-testid="sfc-times">{durations.map((n) => <option key={n} value={n} />)}</datalist>
          </>}
        </> : <label className="wide">{t(M.body)}<textarea rows={4} value={body} onChange={(e) => { setBody(e.target.value); setError('') }} spellCheck={false} /></label>}
        {used && !lastInitial && <span className="wide ld-dim">{t(M.referenced)}</span>}
      </>}
    </DiagramForm>
  )
}

interface GuardRow {
  tr: SfcTransition
  index: number
  y: number
  earlier?: number
  later?: number
}

/** Put a join below all its sources. Priority still follows the text, including conflicts with another row. */
function chartLayout(chart: SfcSection) {
  const byStep = new Map(chart.steps.map((step, index) => [key(step.name), index]))
  const byAnchor = chart.steps.map(() => [] as GuardRow[])
  const latest = new Map<string, GuardRow>()
  chart.transitions.forEach((tr, index) => {
    const row: GuardRow = { tr, index, y: 0 }
    let anchor = 0
    for (const source of tr.sources) {
      const id = key(source.name)
      anchor = Math.max(anchor, byStep.get(id)!)
      const prior = latest.get(id)
      if (prior) {
        prior.later ??= index
        row.earlier = Math.max(prior.index, row.earlier ?? 0)
      }
      latest.set(id, row)
    }
    byAnchor[anchor]!.push(row)
  })

  let top = 14
  const actionIndex = new Map(chart.actions.map((a, i) => [key(a.name), { a, i }]))
  const steps = chart.steps.map((step, i) => {
    const at = top
    const actions = step.associations.map((link) => ({ ...actionIndex.get(key(link.name))!, link })).sort((a, b) => a.i - b.i)
    top += Math.max(actions.length * 32, 32) + 6
    const guards = byAnchor[i]!
    for (const row of guards) {
      row.y = top + 16
      top += 32
    }
    top += 14
    return { step, at, actions, guards }
  })

  // A path outside the vertical line needs its own lane only while the steps it spans overlap.
  const wires: { tr: SfcTransition; start: number; end: number; join: boolean }[] = []
  const straight: GuardRow[] = []
  steps.forEach(({ guards }, i) => {
    for (const row of guards) {
      const { tr, y } = row
      for (const source of tr.sources) {
        const index = byStep.get(key(source.name))!
        if (index !== i) wires.push({ tr, start: steps[index]!.at + 28, end: y - 10, join: true })
      }
      for (const dest of tr.destinations) {
        const index = byStep.get(key(dest.name))!
        if (guards.length === 1 && tr.destinations.length === 1 && index === i + 1) straight.push(row)
        else wires.push({ tr, start: y + (tr.destinations.length > 1 ? 10 : 0), end: steps[index]!.at + 16, join: false })
      }
    }
  })
  const occupied: number[] = []
  wires.sort((a, b) => Math.min(a.start, a.end) - Math.min(b.start, b.end))
  const paths = wires.map((wire) => {
    const free = occupied.findIndex((bottom) => bottom + 3 < Math.min(wire.start, wire.end))
    const lane = free < 0 ? occupied.length : free
    occupied[lane] = Math.max(wire.start, wire.end)
    return { ...wire, lane }
  })
  return { steps, straight, paths, left: 16 + occupied.length * 9, height: top }
}

function Connections({ layout, read }: { layout: ReturnType<typeof chartLayout>; read: Props['read'] }): ReactElement {
  const { left, height, steps, straight, paths } = layout
  const center = left + 72
  return (
    <svg width={left + 118} height={height} aria-hidden="true">
      {steps.map(({ step, at, guards }) => guards.length > 0 &&
        <path key={step.name} d={`M${center} ${at + 36} V${guards.at(-1)!.y}`} />)}
      {straight.map(({ tr, y }) =>
        <path key={tr.start} className={read(tr.result) ? 'on' : ''} d={`M${center} ${y} v29 m-4 -5 l4 5 4 -5`} />)}
      {paths.map(({ tr, start, end, lane, join }, i) =>
        <path key={i} className={read(tr.result) ? 'on' : ''} d={join
          ? `M${left} ${start} H${7 + lane * 9} V${end} H${center} v10`
          : `M${center} ${start} H${7 + lane * 9} V${end} H${left - 1} m-5 -4 l5 4 -5 4`} />)}
      {steps.flatMap(({ guards }) => guards.map(({ tr, y }) => {
        const bar = (at: number) => `M${center - 20} ${at - 2} h40 m-40 4 h40`
        return <g key={tr.start}>
          {tr.sources.length > 1 && <path data-testid="sfc-join" d={bar(y - 10)} />}
          {tr.destinations.length > 1 && <path data-testid="sfc-fork" d={`M${center} ${y} v12 ${bar(y + 10)}`} />}
        </g>
      }))}
    </svg>
  )
}

export function SfcView(props: Props): ReactElement {
  const { chart, readOnly, source, edit, read } = props
  // Keep the scroll position after edits, but never apply offsets captured in an older chart.
  const [draft, setDraft] = useState<{ selection: Selection; chart: SfcSection } | null>(null)
  const select = (selection: Selection | null): void => setDraft(selection && { selection, chart })
  const selection = draft?.chart === chart ? draft.selection : null
  const layout = useMemo(() => chartLayout(chart), [chart])
  const { steps, left, height } = layout
  const unassigned = chart.actions.filter((a) => !chart.steps.some((s) => uses(s, a.name)))
  const action = (a: SfcAction, link?: SfcAssociation): ReactElement => {
    // A shared action may be running on a different step. Stored actions can outlive their step.
    const running = !!link && read(link.requested) === true && read(a.running) === true
    return <button type="button" key={a.name} title={`${a.name}\n${a.body}`} data-testid="sfc-action" data-running={running}
      className={`sfc-action${running ? ' on' : ''}`} disabled={readOnly} onClick={() => select({ kind: 'action', old: a })}>
      {link && <span className="sfc-qualifier" title={link.duration
        ? t(M.mode, { code: link.duration, description: t(M[link.qualifier]) }) : t(M[link.qualifier])}>{link.qualifier} {link.duration}</span>}
      <strong>{a.name}</strong>
      {running && <small>{t(M.running)}</small>}
      <code>{a.body}</code>
    </button>
  }
  return <>
    {!readOnly && <div className="diagram-tools">
      <button type="button" className="ld-btn" data-testid="sfc-add-step" onClick={() => select({ kind: 'step' })}>{t(M.addStep)}</button>
      <button type="button" className="ld-btn" data-testid="sfc-add-transition" onClick={() => select({ kind: 'transition' })}>{t(M.addTransition)}</button>
      <button type="button" className="ld-btn" data-testid="sfc-add-action" onClick={() => select({ kind: 'action' })}>{t(M.addAction)}</button>
    </div>}
    {selection && !readOnly && <Properties {...props} key={`${selection.kind}-${selection.old?.start}`} selection={selection} close={() => select(null)} />}
    <div className="ld-scroll diagram-grid">
      <div className="sfc-chart" style={{ height, minWidth: left + 508 }}>
        <Connections layout={layout} read={read} />
        {steps.map(({ step, at, actions, guards }) => {
          const active = read(step.active) === true
          const elapsed = read(step.elapsed)
          return <div key={step.name}>
            <div className="sfc-row" style={{ left, top: at }}>
              <button type="button" data-testid="sfc-step" data-active={active} disabled={readOnly} title={step.name}
                className={`sfc-step${step.initial ? ' initial' : ''}${active ? ' on' : ''}`} onClick={() => select({ kind: 'step', old: step })}>
                <strong>{step.name}</strong>
                {active ? <small>{t(M.active)} {typeof elapsed === 'number' && t(M.elapsed, { ms: elapsed })}</small> :
                  step.initial && <small>{t(M.initial)}</small>}
              </button>
              {actions.length > 0 && <div className="sfc-actions" aria-label={t(M.actions)}>{actions.map(({ a, link }) => action(a, link))}</div>}
            </div>
            {guards.map(({ tr, y, index, earlier, later }) => {
              const fired = read(tr.result)
              const tested = read(tr.evaluated)
              const parallel = tr.sources.length > 1
              const names = (ends: SfcTransition['sources']): string => ends.map((s) => s.name).join(' + ')
              const endpoints = `${parallel ? names(tr.sources) : ''} → ${names(tr.destinations)}`
              return <div className="sfc-row" key={tr.start} style={{ left: left + 56, top: y - 16 }}>
                <button type="button" data-testid="sfc-transition" className={`sfc-transition${fired ? ' on' : ''}`}
                  disabled={readOnly} title={`${tr.guard}  ${endpoints}`} onClick={() => select({ kind: 'transition', old: tr })}>
                  <span className="sfc-bar" />
                  <span className="sfc-priority" title={t(M.priority)} aria-label={t(M.order, { number: index + 1 })}>{index + 1}</span>
                  <code>{tr.guard}</code>
                  {tested && <small>{t(fired ? M.taken : M.waiting)}</small>}
                  <b>{endpoints}</b>
                </button>
                {!readOnly && earlier !== undefined && <button type="button" className="ld-btn" title={t(M.first)}
                  onClick={() => edit(moveTransition(source, chart, index, earlier))}>↑</button>}
                {!readOnly && later !== undefined && <button type="button" className="ld-btn" title={t(M.later)}
                  onClick={() => edit(moveTransition(source, chart, index, later))}>↓</button>}
              </div>
            })}
          </div>
        })}
      </div>
      {unassigned.length > 0 && <div className="diagram-tools">{t(M.unassigned)}{unassigned.map((a) => action(a))}</div>}
    </div>
  </>
}
