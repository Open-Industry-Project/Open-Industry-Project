import { useEffect, useMemo, useRef, useState } from 'react'
import { defineMessages, t } from '../../core/i18n'
import { BreakpointPicker, useBreakpointTags } from './BreakpointPicker'
import { STALL_TIME, type FlowFactKind } from '../../core/flow/flowFacts'
import { sameBreakpoint, type EventBreakpoint } from '../../core/flow/eventRules'
import { listPackages } from '../../core/parts/partRegistry'
import { isCargoPackage } from '../../core/parts/partPackage'
import type { Comparison, ComparisonRow as Row, ConditionRule, Predicate } from '../../core/flow/conditions'
import type { EditorController } from '../controller'
import { checkedPredicate } from '../program/breakpointTags'
import { sameCondition } from '../../core/flow/conditions'
import { zoneKey, type ZoneBreakpoint } from '../../core/flow/flowFacts'
import { rigGeometryOf } from '../rigTree'
import { breakpointExpression } from '../breakpointExpression'

const M = defineMessages('breakpointBuilder', {
  add: 'Add breakpoint', cancel: 'Cancel', type: 'Trigger when', name: 'Name (optional)',
  action: 'On trigger', pause: 'Pause simulation', log: 'Log only',
  change: 'PLC variable changes', rise: 'Becomes TRUE (rising edge)', fall: 'Becomes FALSE (falling edge)',
  high: 'Remains TRUE for...', low: 'Remains FALSE for...',
  compare: 'PLC comparison', expression: 'Structured Text condition', time: 'Simulation time',
  category: 'Category', plc: 'PLC variable', product: 'Product', equipment: 'Equipment', advanced: 'Advanced',
  zone: 'Zone', simulation: 'Simulation', location: 'Location', anywhere: 'Anywhere', anyProduct: 'Any product',
  duration: 'Stall duration in seconds', shared: 'This duration applies to all stall breakpoints.',
  minStall: 'Enter at least {seconds} seconds.', origin: 'Location is the last conveyor or, if unknown, the source that spawned the product.',
  dropped: 'Falls to the floor', tipped: 'Tips over', stalled: 'Stalls on a running conveyor',
  flicker: 'Sensor flickers', failed: 'Robot operation fails', inside: 'Spawns inside a solid',
  through: 'Moving part or load passes through a solid', lost: 'Falls below ground',
  edit: 'Edit breakpoint', save: 'Save changes', range: 'Within range', upper: 'Upper bound',
  invalidRange: 'Enter two numbers with the lower bound first.', loading: 'Reading PLC variables...',
  invalidTime: 'Enter a non-negative number of seconds.', invalidCargo: 'Enter a non-negative whole cargo ID.',
  choose: 'Choose value', op: 'Operator', value: 'Value', more: 'Add condition', remove: 'Remove condition',
  all: 'All conditions', any: 'Any condition', join: 'Match', once: 'Trigger only once',
  seconds: 'Time in seconds', hold: 'Hold for (seconds)', area: 'Detection zone',
  enter: 'Enters', leave: 'Exits', direction: 'Transition', cargo: 'Cargo ID (optional)',
  duplicate: 'This breakpoint already exists. Edit the existing rule to change it.', empty: 'No detection zones in this scene.',
  syntax: 'Use exact watch keys, comparisons, parentheses and Boolean operators. Calls and assignments are unavailable.',
  invalid: 'Check the expression for missing operands, unsupported operators or unmatched parentheses.', example: 'Enter a number, Boolean or quoted string.',
  cost: 'Reading PLC values every physics step can slow large programs.',
  at: 'Simulation reaches {seconds} s', held: '{condition} for {seconds} s',
  changes: '{key} changes', rises: '{key} becomes true', falls: '{key} becomes false',
})

export function conditionLabel({ test, hold }: ConditionRule) {
  if (test.type === 'time') return t(M.at, { seconds: test.seconds })
  if (test.type === 'expression') return hold ? t(M.held, { condition: test.source, seconds: hold }) : test.source
  return t(test.type === 'change' ? M.changes : test.type === 'rise' ? M.rises : M.falls, { key: test.key })
}

const plcTypes = ['change', 'rise', 'fall', 'compare'] as const
type RuleType = typeof plcTypes[number] | 'expression' | 'time' | 'zone' | 'event'
const categories = ['plc', 'expression', 'product', 'equipment', 'zone', 'simulation', 'advanced'] as const
type Category = typeof categories[number]
const events = {
  product: ['dropped', 'tipped', 'stalled'],
  equipment: ['flicker', 'failed'],
  advanced: ['inside', 'through', 'lost'],
} as const satisfies Record<string, readonly FlowFactKind[]>

function categoryFor(type: RuleType, kind: FlowFactKind): Category {
  if (type === 'event') return kind === 'flicker' || kind === 'failed' ? 'equipment'
    : kind === 'dropped' || kind === 'tipped' || kind === 'stalled' ? 'product' : 'advanced'
  if (type === 'time') return 'simulation'
  return type === 'zone' || type === 'expression' ? type : 'plc'
}
const operators: Comparison[] = ['=', '<>', '>', '>=', '<', '<=']
function comparison(rows: Row[], join: 'AND' | 'OR'): Predicate | undefined {
  let result: Predicate | undefined
  for (const row of rows) {
    const key = row.key.trim()
    const text = row.value.trim()
    if (!key || !text) return
    const value = /^(true|false)$/i.test(text) ? text.toLowerCase() === 'true'
      : /^'(?:[^']|'')*'$/.test(text) ? text.slice(1, -1).replaceAll("''", "'") : Number(text)
    if (typeof value === 'number' ? !Number.isFinite(value) : row.op !== '=' && row.op !== '<>') return
    let next: Predicate
    if (row.op === 'range') {
      if (typeof value !== 'number' || !row.upper?.trim() || !Number.isFinite(+row.upper) || +row.upper < value) return
      next = { op: 'AND',
        left: { op: '>=', left: { op: 'key', key }, right: { op: 'literal', value } },
        right: { op: '<=', left: { op: 'key', key }, right: { op: 'literal', value: +row.upper } } }
    } else next = { op: row.op, left: { op: 'key', key }, right: { op: 'literal', value } }
    result = result ? { op: join, left: result, right: next } : next
  }
  return result
}

export type BreakpointTarget = {
  part?: string; key?: string; mode?: 'change' | 'rise' | 'fall'
  rule?: ConditionRule; event?: EventBreakpoint; general?: boolean; zone?: ZoneBreakpoint; variable?: boolean
}

export function BreakpointBuilder({ controller, target, done }: {
  controller: EditorController
  target: BreakpointTarget
  done: () => void
}) {
  const { sim, store } = controller
  const state = store.getState()
  const { parts } = state.scene
  const config = sim.flowFacts.breakpoints
  const original = target.rule
  const test = original?.test
  const visual = test?.type === 'expression' ? test.comparison : undefined
  const editing = !!(original || target.event || target.zone || target.variable)
  const initial = visual ? 'compare' : test?.type ?? (target.zone ? 'zone' : target.part || target.event ? 'event' : target.mode ?? 'change')
  const [type, setType] = useState<RuleType>(initial)
  const [rows, setRows] = useState<Row[]>(visual?.rows ?? [{ key: test && 'key' in test ? test.key : target.key ?? '', op: '=', value: '' }])
  const [join, setJoin] = useState<'AND' | 'OR'>(visual?.join ?? 'AND')
  const [name, setName] = useState(original?.name ?? (target.variable ? config.variableLabel : '') ?? '')
  const [source, setSource] = useState(test?.type === 'expression' ? test.source : '')
  const [seconds, setSeconds] = useState(String(test?.type === 'time' ? test.seconds : original?.hold ?? 0))
  const [once, setOnce] = useState(!!(original?.once || target.event?.once))
  const [logOnly, setLogOnly] = useState(!!(original?.logOnly || target.event?.logOnly || target.zone?.logOnly))
  const [part, setPart] = useState(target.event?.part ?? target.part ?? '')
  const [kind, setKind] = useState<FlowFactKind>(target.event?.kind ?? 'dropped')
  const category = categoryFor(type, kind)
  const [product, setProduct] = useState(target.event?.productId ?? '')
  const [stall, setStall] = useState(String(config.stallSeconds))
  const hasProduct = kind === 'dropped' || kind === 'tipped'
  const products = useMemo(() => {
    void state.packageRev
    return category === 'product' ? listPackages().filter(isCargoPackage).sort((a, b) => a.name.localeCompare(b.name)) : []
  }, [category, state.packageRev])
  const [cargo, setCargo] = useState(target.zone ? String(target.zone.cargo ?? '') : '')
  const [exit, setExit] = useState(!!target.zone?.exit)
  const [selectedZone, setSelectedZone] = useState(target.zone)
  const zones = useMemo(() => type !== 'zone' ? [] : parts.flatMap(p =>
    rigGeometryOf(p)?.links.filter(l => l.zone).map(l => ({ part: p.id, link: l.name, label: (p.name || p.id) + ' / ' + l.name })) ?? []
  ).sort((a, b) => Number(b.part === target.part) - Number(a.part === target.part)), [parts, type, target.part])
  const zone = selectedZone ? zones.find(z => z.part === selectedZone.part && z.link === selectedZone.link) : zones[0]
  const catalog = useBreakpointTags(controller, type !== 'event' && type !== 'time' && type !== 'zone')
  const { tags } = catalog
  const isPLC = type !== 'time' && type !== 'event' && type !== 'zone'
  const timed = type === 'compare' || type === 'expression'
  const raw = rows[0]!.key.trim()
  const key = tags?.resolve(raw) ?? raw
  const keyKind = tags?.kind(key)
  const draft = type === 'compare' ? comparison(rows, join) : type === 'expression' ? breakpointExpression(source) : undefined
  const checked = draft && tags ? checkedPredicate(draft, tags) : undefined
  const predicate = checked?.predicate
  const validTime = seconds !== '' && Number.isFinite(+seconds) && +seconds >= 0
  const validCargo = !cargo || (Number.isSafeInteger(+cargo) && +cargo >= 0)
  const invalidKey = type === 'compare' ? rows.map(r => r.key && tags?.error(r.key)).find(Boolean)
    : !timed && raw ? tags?.error(key, type === 'rise' || type === 'fall') : undefined
  const zoneRule = zone && { part: zone.part, link: zone.link, exit, cargo: cargo ? +cargo : undefined }
  const keepScope = target.event && target.event.kind === kind && target.event.part === (part || undefined)
  const eventRule: EventBreakpoint = {
    kind, part: part || undefined, anyLink: keepScope ? target.event?.anyLink : true,
    link: keepScope ? target.event?.link : undefined, productId: hasProduct && product || undefined,
    once, logOnly, disabled: target.event?.disabled,
  }
  function duplicate() {
    if (type === 'zone') return zoneRule && [config.zone, ...(config.zones ?? [])].some(z =>
      z && z !== target.zone && zoneKey(z) === zoneKey(zoneRule))
    if (type === 'event') return (config.kinds.includes(kind) && !!eventRule.anyLink && !part && !eventRule.productId
      && !(target.general && target.event?.kind === kind))
      || config.repeats?.some(r => r !== target.event && sameBreakpoint(r, eventRule))
    if (type === 'change' && config.variable === key && !target.variable) return true
    const next = type === 'time' ? { type, seconds: +seconds }
      : type === 'compare' || type === 'expression' ? predicate && { type: 'expression' as const, source, predicate }
        : { type, key }
    return next && config.conditions?.some(r => r.id !== original?.id && r.hold === (timed ? +seconds : 0) && sameCondition(r.test, next))
  }
  function validationError() {
    if (type === 'event' && kind === 'stalled' && (!Number.isFinite(+stall) || +stall < STALL_TIME)) return t(M.minStall, { seconds: STALL_TIME })
    if (duplicate()) return t(M.duplicate)
    if (type === 'zone' && !validCargo) return t(M.invalidCargo)
    if ((timed || type === 'time') && !validTime) return t(M.invalidTime)
    if (!isPLC || !tags) return
    if (invalidKey || checked?.error) return invalidKey || checked?.error
    if (type === 'expression' && source && !draft) return t(M.invalid)
    if (type === 'compare' && !draft && rows.every(r => r.key && r.value)) {
      return t(rows.some(r => r.op === 'range') ? M.invalidRange : M.example)
    }
  }
  const error = validationError()
  const valid = !error && (type === 'zone' ? !!zone : type === 'event' ? (!part || parts.some(p => p.id === part)) : type === 'time' ? validTime
    : !!tags && (timed ? !!predicate : !!key))
  const quick = useRef(target.mode)
  useEffect(() => {
    if (!quick.current || !tags) return
    const mode = quick.current
    quick.current = undefined
    if (!valid || raw !== target.key || type !== mode) return
    const latest = sim.flowFacts.breakpoints
    const rule: ConditionRule = { id: crypto.randomUUID(), hold: 0, test: { type: mode, key } }
    sim.setFlowBreakpoints({ ...latest, conditions: [...(latest.conditions ?? []), rule] })
    done()
  }, [tags, valid, raw, target.key, type, sim, key, done])

  function save() {
    if (!valid) return
    if (type === 'zone' && zoneRule) {
      const legacy = !!target.zone && target.zone === config.zone
      const next = { ...zoneRule, logOnly, disabled: legacy ? config.zoneDisabled : target.zone?.disabled }
      sim.setFlowBreakpoints({ ...config, ...(legacy ? { zone: undefined, zoneDisabled: undefined, zoneLabel: undefined,
        setByAgent: config.setByAgent?.filter(k => k !== 'zone') } : {}),
        zones: [...(config.zones ?? []).filter(z => z !== target.zone), next] })
    } else if (type === 'event') {
      const clearKind = target.general ? target.event?.kind : undefined
      const repeats = config.repeats ?? []
      sim.setFlowBreakpoints({ ...config,
        kinds: config.kinds.filter(k => k !== clearKind),
        setByAgent: config.setByAgent?.filter(k => k !== clearKind),
        stallSeconds: kind === 'stalled' ? +stall : config.stallSeconds,
        repeats: target.event && !target.general ? repeats.map(r => r === target.event ? eventRule : r) : [...repeats, eventRule],
      })
    } else {
      let test: ConditionRule['test']
      if (type === 'time') test = { type, seconds: +seconds }
      else if (type === 'compare' || type === 'expression') {
        if (!predicate) return
        const text = rows.map(r => r.op === 'range' ? '(' + r.key + ' >= ' + r.value + ' AND ' + r.key + ' <= ' + r.upper + ')'
          : [r.key.trim(), r.op, r.value.trim()].join(' ')).join(' ' + join + ' ')
        test = { type: 'expression', source: type === 'compare' ? text : source.trim(), predicate, comparison: type === 'compare' ? { rows, join } : undefined }
      } else if (type !== 'zone') test = { type, key }
      else return
      const disabled = target.variable ? config.variableDisabled : original?.disabled
      const rule: ConditionRule = { test, name: name.trim(), once, logOnly, hold: timed ? +seconds : 0, id: crypto.randomUUID(), disabled }
      if (original && original.hold === rule.hold && sameCondition(original.test, test)) rule.id = original.id
      const conditions = config.conditions ?? []
      sim.setFlowBreakpoints({ ...config, ...(target.variable ? { variable: undefined, variableLabel: undefined,
        variableDisabled: undefined, setByAgent: config.setByAgent?.filter(k => k !== 'variable') } : {}),
        conditions: original ? conditions.map(r => r.id === original.id ? rule : r) : [...conditions, rule] })
    }
    done()
  }
  return <div className="event-settings break-form">
    <header><strong>{t(editing ? M.edit : M.add)}</strong></header>
    <div className="event-conditions break-builder">
      <label>{t(M.category)}<select aria-label={t(M.category)} value={category} onChange={e => {
        const choice = e.target.value as Category
        if (choice === 'product' || choice === 'equipment' || choice === 'advanced') {
          setType('event')
          setKind(events[choice][0])
        } else setType(choice === 'plc' ? 'change' : choice === 'simulation' ? 'time' : choice)
        setSeconds('0')
      }}>
        {categories.filter(c => {
          if (!editing) return true
          if (initial === 'zone') return c === 'zone'
          return initial === 'event' ? c in events : c === 'plc' || c === 'expression' || c === 'simulation'
        }).map(c => <option key={c} value={c}>{t(M[c])}</option>)}
      </select></label>
      {category === 'plc' && <label>{t(M.type)}<select aria-label={t(M.type)} value={type} onChange={e => {
        const choice = e.target.value
        if (choice === 'high' || choice === 'low') {
          setType('compare')
          setRows([{ key, op: '=', value: choice === 'high' ? 'TRUE' : 'FALSE' }])
          setSeconds('1')
        } else {
          setType(choice as RuleType)
          setSeconds('0')
        }
      }}>
        {plcTypes.filter(k => k === type || (k !== 'rise' && k !== 'fall') || !keyKind || keyKind === 'boolean')
          .map(k => <option key={k} value={k}>{t(M[k])}</option>)}
        {keyKind === 'boolean' && <>
          <option value="high">{t(M.high)}</option>
          <option value="low">{t(M.low)}</option>
        </>}
      </select></label>}
      {(category === 'product' || category === 'equipment' || category === 'advanced') && <>
        <label>{t(M.type)}<select aria-label={t(M.type)} value={kind} onChange={e => setKind(e.target.value as FlowFactKind)}>
          {events[category].map(k => <option key={k} value={k}>{t(M[k])}</option>)}
        </select></label>
        {hasProduct && <label>{t(M.product)}<select aria-label={t(M.product)} value={product} onChange={e => setProduct(e.target.value)}>
          <option value="">{t(M.anyProduct)}</option>
          {products.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select></label>}
        <label>{t(M.location)}<select aria-label={t(M.location)} value={part} onChange={e => setPart(e.target.value)}>
          <option value="">{t(M.anywhere)}</option>
          {part && !parts.some(p => p.id === part) && <option value={part} disabled>{part}</option>}
          {parts.map(p => <option key={p.id} value={p.id}>{p.name || p.id}</option>)}
        </select></label>
        {kind === 'dropped' && <small>{t(M.origin)}</small>}
        {kind === 'stalled' && <>
          <label>{t(M.duration)}<input type="number" min={STALL_TIME} step="any" value={stall} onChange={e => setStall(e.target.value)} /></label>
          <small>{t(M.shared)}</small>
        </>}
      </>}
      {type === 'zone' && <>
        {zones.length ? <select aria-label={t(M.area)} value={zone ? zones.indexOf(zone) : -1} onChange={e => setSelectedZone(zones[+e.target.value])}>
          {!zone && <option value={-1} disabled>{t(M.area)}</option>}
          {zones.map((z, i) => <option key={i} value={i}>{z.label}</option>)}
        </select> : <p>{t(M.empty)}</p>}
        <select aria-label={t(M.direction)} value={Number(exit)} onChange={e => setExit(!!+e.target.value)}>
          <option value={0}>{t(M.enter)}</option><option value={1}>{t(M.leave)}</option>
        </select>
        <label>{t(M.cargo)}<input type="number" min={0} value={cargo} onChange={e => setCargo(e.target.value)} /></label>

      </>}
      {isPLC && type !== 'expression' && <>
        {type === 'compare' && rows.length > 1 && <select aria-label={t(M.join)} value={join} onChange={e => setJoin(e.target.value as typeof join)}>
          <option value="AND">{t(M.all)}</option><option value="OR">{t(M.any)}</option>
        </select>}
        {(type === 'compare' ? rows : rows.slice(0, 1)).map((row, i) => {
          const update = (patch: Partial<Row>) => setRows(rows.map(r => r === row ? { ...row, ...patch } : r))
          const valueKind = tags?.kind(tags.resolve(row.key) ?? row.key)
          const ordered = !valueKind || valueKind === 'number'
          return <div className="break-row" key={i}>
            <BreakpointPicker catalog={catalog} value={row.key} change={key => {
              const next = tags?.kind(tags.resolve(key) ?? key)
              if (next && next !== 'boolean' && (type === 'rise' || type === 'fall')) setType('change')
              update(next && next !== valueKind && next !== 'number' ? { key, op: '=', value: '' } : { key })
            }} />
            {type === 'compare' && <div className="break-comparison">
              <select aria-label={t(M.op)} value={row.op} onChange={e => update({ op: e.target.value as Row['op'] })}>
                {operators.slice(0, ordered ? operators.length : 2).map(op => <option key={op}>{op}</option>)}
                {ordered && <option value="range">{t(M.range)}</option>}
              </select>
              {valueKind === 'boolean' ? <select aria-label={t(M.value)} value={row.value.toUpperCase()} onChange={e => update({ value: e.target.value })}>
                <option value="">{t(M.choose)}</option>
                {['TRUE', 'FALSE'].map(v => <option key={v}>{v}</option>) /* i18n-ok: IEC literals */}
              </select> : <input aria-label={t(M.value)} placeholder={t(M.value)} value={row.value} onChange={e => update({ value: e.target.value })} />}
              {row.op === 'range' && <input aria-label={t(M.upper)} placeholder={t(M.upper)} value={row.upper ?? ''} onChange={e => update({ upper: e.target.value })} />}
              {rows.length > 1 && <button aria-label={t(M.remove)} onClick={() => setRows(rows.filter(r => r !== row))}>×</button>}
            </div>}
          </div>
        })}
        {type === 'compare' && <><small>{t(M.example)}</small>
          <button onClick={() => setRows([...rows, { key: '', op: '=', value: '' }])}>{t(M.more)}</button></>}
      </>}
      {type === 'expression' && <>
        <textarea aria-label={t(M.expression)} maxLength={512} value={source} onChange={e => setSource(e.target.value)} />
        <small>{t(M.syntax)}</small>
      </>}
      {(timed || type === 'time') && <label>{t(type === 'time' ? M.seconds : M.hold)}
        <input type="number" min={0} step="any" value={seconds} onChange={e => setSeconds(e.target.value)} /></label>}
      {(isPLC || type === 'time') && <>
        <input aria-label={t(M.name)} placeholder={t(M.name)} value={name} onChange={e => setName(e.target.value)} />
      </>}
      <label>{t(M.action)}<select aria-label={t(M.action)} value={logOnly ? 'log' : 'pause'} onChange={e => setLogOnly(e.target.value === 'log')}>
        <option value="pause">{t(M.pause)}</option>
        <option value="log">{t(M.log)}</option>
      </select></label>
      {type !== 'zone' && <label><input type="checkbox" checked={once} onChange={e => setOnce(e.target.checked)} />{t(M.once)}</label>}
      {error && <span role="alert">{error}</span>}
      {isPLC && <small>{t(tags ? M.cost : M.loading)}</small>}
    </div>
    <footer><button onClick={done}>{t(M.cancel)}</button>
      <button className="event-done" disabled={!valid} onClick={save}>{t(editing ? M.save : M.add)}</button></footer>
  </div>
}
