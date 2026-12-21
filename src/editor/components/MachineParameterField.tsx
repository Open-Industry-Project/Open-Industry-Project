import { useState } from 'react'
import type { MachineParameter, MachineParameterValue } from '../../core/scene/machineParameters'
import { getPackage } from '../../core/parts/partRegistry'

interface Props {
  parameter: Pick<MachineParameter, 'kind' | 'min' | 'max' | 'choices' | 'unit'>
  value: MachineParameterValue
  onChange: (value: MachineParameterValue) => void
  disabled?: boolean
  testId?: string
}

/** Both the creator's default and the placement's setting use the same input. */
export function MachineParameterField({ parameter: p, value, onChange, disabled, testId }: Props) {
  const [typing, setTyping] = useState<string | null>(null)
  if (p.kind === 'boolean') return <input type="checkbox" data-testid={testId} checked={value === true}
    disabled={disabled} onChange={e => onChange(e.target.checked)} />
  if (p.kind === 'enum' || p.kind === 'product') return <select value={String(value)} disabled={disabled} data-testid={testId}
    onChange={e => onChange(e.target.value)}>
    {p.choices?.map(id => <option value={id} key={id}>{p.kind === 'product' ? getPackage(id)?.name ?? id : id}</option>)}
  </select>
  if (p.kind === 'text') return <input type="text" data-testid={testId} value={String(value)} disabled={disabled}
    onChange={e => onChange(e.target.value)} />
  return <span className="machine-setting-number">
    <input type="number" step="any" min={p.min} max={p.max} required value={typing ?? String(value)}
      disabled={disabled} data-testid={testId} onChange={e => {
        setTyping(e.target.value)
        if (Number.isFinite(e.target.valueAsNumber)) onChange(e.target.valueAsNumber)
      }} onBlur={() => setTyping(null)} />
    {p.unit && <span>{p.unit}</span>}
  </span>
}
