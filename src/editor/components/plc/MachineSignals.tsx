import { useId, useMemo, useState, type ReactElement } from 'react'
import { defineMessages, t } from '../../../core/i18n'
import { canMapSignal, type MachineSignal, type MachineTag } from '../../program/machines'
import {
  machineChoice, machineElement, machineIndex, machineVariableLabel, type MachineArray, type MachineVariable,
} from '../../program/machineVariables'

const M = defineMessages('machineSignals', {
  filter: 'Filter signals',
  range: '{first}–{last} of {total}',
  previous: 'Previous signals',
  next: 'Next signals',
  choose: 'Choose a variable',
  index: 'Array index from {lo} to {hi}',
})

const PAGE_SIZE = 64

export function MachineArrayIndex({ array, value, change, testId, disabled }: {
  array: MachineArray; value: string; change: (name: string) => void; testId: string; disabled?: boolean
}) {
  const label = t(M.index, { lo: array.lo, hi: array.hi })
  return <input aria-label={label} title={label} data-testid={testId + '-index'} required disabled={disabled}
    type="number" min={array.lo} max={array.hi} step={1} value={machineIndex(array, value) ?? ''}
    onChange={e => change(machineElement(array, e.currentTarget.value))} />
}

export function MachineVariablePicker({ choices, value, change, label, testId, disabled, describe }: {
  choices: MachineVariable[]; value: string; change: (name: string) => void; label: string; testId: string
  disabled?: boolean; describe?: (v: MachineVariable) => string
}) {
  const selected = machineChoice(choices, value)
  const array = selected?.array
  const vars = choices.length > PAGE_SIZE ? choices.map(machineVariableLabel) : null
  const picker = vars ? <VariablePicker vars={vars} value={value} label={label} disabled={!!disabled} testId={testId}
    change={name => change(choices[vars.indexOf(name)]?.name ?? name)} /> :
    <select required disabled={disabled} data-testid={testId} aria-label={label}
    value={selected?.name ?? ''} onChange={e => change(e.target.value)}>
    <option value="">{label}</option>
    {choices.map(v => <option key={v.name} value={v.name}>{describe ? describe(v) : machineVariableLabel(v)}</option>)}
  </select>
  return array ? <div className="machine-indexed-variable">
    {picker}
    <MachineArrayIndex array={array} value={value} change={change} testId={testId} disabled={disabled} />
  </div> : picker
}

export function SignalList<T extends MachineSignal | string>({ signals, children }: { signals: T[]; children: (visible: T[]) => ReactElement }) {
  const [query, setQuery] = useState('')
  const [offset, setOffset] = useState(0)
  const filtered = useMemo(() => {
    const key = query.trim().toLowerCase()
    return key ? signals.filter(s => (typeof s === 'string' ? s : s.tag).toLowerCase().includes(key)) : signals
  }, [signals, query])
  if (signals.length <= PAGE_SIZE) return children(signals)
  const start = offset >= filtered.length ? 0 : offset
  const shown = filtered.slice(start, start + PAGE_SIZE)
  return <>
    <label className="machine-field">{t(M.filter)}
      <input type="search" value={query} onChange={e => { setQuery(e.target.value); setOffset(0) }} />
    </label>
    <div className="inspector-pages">
      <button type="button" disabled={!start} aria-label={t(M.previous)} onClick={() => setOffset(start - PAGE_SIZE)}>‹</button>
      <span aria-live="polite">{t(M.range, { first: shown.length ? start + 1 : 0, last: start + shown.length, total: filtered.length })}</span>
      <button type="button" disabled={start + PAGE_SIZE >= filtered.length} aria-label={t(M.next)} onClick={() => setOffset(start + PAGE_SIZE)}>›</button>
    </div>
    {children(shown)}
  </>
}

// Avoid a select containing every PLC variable for every signal on the page.
export function VariablePicker({ signal, vars, value, change, testId, label, disabled }: {
  signal?: MachineSignal; vars: MachineTag[] | string[]; value: string; change: (name: string) => void
  testId: string; label?: string; disabled: boolean
}) {
  const [focused, setFocused] = useState(false)
  const id = useId()
  const small = vars.length <= PAGE_SIZE
  const matches: string[] = []
  if (small || (focused && !disabled)) {
    const key = small ? '' : value.toUpperCase()
    for (const v of vars) {
      if (signal && typeof v !== 'string' && !canMapSignal(signal, v)) continue
      const name = typeof v === 'string' ? v : v.name
      if (!key || name.toUpperCase().includes(key)) matches.push(name)
      if (matches.length >= PAGE_SIZE) break
    }
  }
  const field = { 'data-testid': testId, 'aria-label': label, disabled, value }
  if (small) return (
    <select {...field} onChange={e => change(e.target.value)}>
      <option value="">{label ?? t(M.choose)}</option>
      {matches.map(name => <option key={name} value={name}>{name}</option>)}
    </select>
  )
  return <>
    <input type="text" list={id} {...field} placeholder={label ?? t(M.choose)}
      onChange={e => change(e.target.value)} onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} />
    <datalist id={id}>{matches.map(name => <option key={name} value={name} />)}</datalist>
  </>
}
