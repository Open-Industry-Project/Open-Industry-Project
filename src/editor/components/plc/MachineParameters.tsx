import { useMemo, useState } from 'react'
import { defineMessages, t } from '../../../core/i18n'
import { getPackage } from '../../../core/parts/partRegistry'
import type { MachineParameter, MachineParameterTarget, MachineParameterValue } from '../../../core/scene/machineParameters'
import {
  machineParameterOptions, removeMachineParameter, sameParameterTarget, saveMachineParameter, type MachineParameterOption,
} from '../../program/machineParameters'
import type { MachineProgram } from '../../program/machines'
import { machineIndex } from '../../program/machineVariables'
import type { ProgramSurface } from '../../../plc/programSurface'
import type { EditorStore } from '../../store/store'
import { MachineParameterField } from '../MachineParameterField'
import { CloseIcon } from '../toolbarIcons'
import { MachineArrayIndex } from './MachineSignals'
import '../../styles/machine-parameters.css'

const M = defineMessages('machineParameterEditor', {
  title: 'Machine parameters',
  intro: 'Expose settings in the Inspector. Each copy keeps its own values.',
  add: 'Add parameter',
  edit: 'Edit',
  remove: 'Remove',
  cancel: 'Cancel',
  save: 'Save parameter',
  targets: { one: '{count} target', other: '{count} targets' },
  select: 'Choose a target',
  target: 'Target {index}',
  part: 'Equipment properties',
  position: 'Part positions in machine coordinates',
  port: 'Port positions relative to their anchors',
  plc: 'PLC inputs',
  more: 'Add target',
  removeTarget: 'Remove target {index}',
  missing: 'Unavailable target',
  none: 'This machine has no available settings. Add equipment or declare an unused PLC input.',
  label: 'Inspector label',
  default: 'Default value',
  unit: 'Unit',
  min: 'Minimum',
  max: 'Maximum',
  allowed: 'Available products',
  unchanged: 'This copy keeps its current value of {value}. Reset it in the Inspector to use the new default.',
  scale: 'Scale',
  offset: 'Offset',
  formula: 'Target value = setting × scale + offset',
  preview: 'At default → {value}',
  follow: 'Keep current position',
  keep: 'Calculate the offset that keeps this position at the current setting.',
  on: 'On',
  off: 'Off',
})

interface Props {
  program: MachineProgram
  surface: ProgramSurface | null
  store: EditorStore
  locked: boolean
  busy: boolean
  run: (fn: () => Promise<void>) => void
}

function display(value: MachineParameterValue, unit?: string) {
  if (typeof value === 'boolean') return t(value ? M.on : M.off)
  return unit ? value + ' ' + unit : String(value)
}

function targetId(target: MachineParameterTarget) {
  switch (target.kind) {
    case 'plc': return 'plc:' + target.variable
    case 'position': return 'position:' + target.part + ':' + target.axis
    case 'port': return 'port:' + target.port + ':' + target.axis
    case 'part': return 'part:' + target.part + ':' + target.key + (target.row === undefined ? '' : ':' + target.row + ':' + target.column)
  }
}

function starter(option: MachineParameterOption): MachineParameter {
  const { name, kind, value, min, max, unit, choices, target } = option
  return {
    name, kind, value, default: value, targets: [target],
    ...(min !== undefined && { min }), ...(max !== undefined && { max }), ...(unit && { unit }),
    ...(choices && { choices: kind === 'product' ? [String(value)] : choices }),
  }
}

function coordinateOffset(position: MachineParameterValue, scale: number, setting: MachineParameterValue) {
  return Number((Number(position) - scale * Number(setting)).toFixed(12))
}

function addedTarget(parameter: MachineParameter, option: MachineParameterOption): MachineParameterTarget {
  const target = option.target
  if (target.kind !== 'position' && target.kind !== 'port') return target
  // A straight belt grows from its inlet. Keep the initial setback from the outlet.
  return { ...target, scale: 1, offset: coordinateOffset(option.value, 1, parameter.value) }
}

function ParameterEditor({ program, surface, initial, store, busy, save, close }: Pick<Props, 'program' | 'surface' | 'store' | 'busy'> & {
  initial?: MachineParameter
  save: (next: MachineParameter) => void
  close: () => void
}) {
  const [draft, setDraft] = useState(initial)
  const [adding, setAdding] = useState(!initial)
  const { options, error } = useMemo(() => {
    try {
      const occupied = program.parameters?.filter(p => p.name !== initial?.name).flatMap(p => p.targets) ?? []
      const all = machineParameterOptions(store.getState(), program.machineRoot, surface ? { surface, occupied } : undefined)
      return { options: all.filter(o => !occupied.some(target => sameParameterTarget(o.target, target))) }
    } catch (e) { return { options: [], error: e instanceof Error ? e.message : String(e) } }
  }, [program, initial, store, surface])
  const targets = draft?.targets ?? []
  const original = (target: MachineParameterTarget) => options.find(o => o.array && target.kind === 'plc'
    ? machineIndex(o.array, target.variable) !== undefined : sameParameterTarget(o.target, target))
  const unused = options.filter(o => {
    if (!draft || (!o.array && targets.some(target => sameParameterTarget(o.target, target)))) return false
    if (o.kind === 'text' && (draft.kind === 'enum' || draft.kind === 'product')) return true
    return o.kind === draft.kind && (!o.choices || draft.choices?.every(value => o.choices!.includes(value)))
  })
  const patch = (change: Partial<MachineParameter>) => draft && setDraft({ ...draft, ...change })
  const replace = (index: number, target: MachineParameterTarget) =>
    patch({ targets: targets.map((v, i) => i === index ? target : v) })
  function choose(index: number, id: string) {
    const option = options.find(o => targetId(o.target) === id)
    if (!option) return
    if (!draft || (!index && targets.length === 1 && !adding)) {
      if (draft && initial && draft.kind === option.kind) patch({ targets: [option.target] })
      else {
        const next = starter(option)
        if (draft && draft.name !== original(targets[0]!)?.name) next.name = draft.name
        setDraft(next)
      }
    } else if (index === targets.length) patch({ targets: [...targets, addedTarget(draft, option)] })
    else replace(index, addedTarget(draft, option))
    setAdding(false)
  }
  const overridden = initial && initial.value !== initial.default && initial.kind === draft?.kind
  const changeDefault = (value: MachineParameterValue) => patch({ default: value, value: overridden ? initial.value : value })
  const products = draft?.kind === 'product' ? original(targets[0]!)?.choices : undefined
  const rows = adding ? [...targets, undefined] : targets
  return <form onSubmit={e => {
    e.preventDefault()
    if (!adding && draft) save({ ...draft, name: draft.name.trim() })
  }}>
    <fieldset className="ctl-ext" disabled={busy}>
      {error ? <span role="alert" className="props-error">{error}</span> : options.length === 0 && <span className="ctl-dim">{t(M.none)}</span>}
      {rows.map((target, i) => {
        const selected = target && original(target)
        const available = !draft || rows.length === 1 ? options : selected ? [selected, ...unused.filter(o => o !== selected)] : unused
        const numeric = draft?.kind === 'number' && target && target.kind !== 'plc'
        const coordinate = target?.kind === 'position' || target?.kind === 'port'
        const index = i + 1
        return <div key={selected?.array ? i : target ? targetId(target) : 'new'} className="machine-parameter-target">
          <div className="machine-connection">
            <select required autoFocus={!target} data-testid="machine-parameter-target" aria-label={t(M.target, { index })}
              value={selected ? targetId(selected.target) : ''} onChange={e => choose(i, e.target.value)}>
              <option value="" disabled>{t(target ? M.missing : M.select)}</option>
              {(['part', 'plc', 'position', 'port'] as const).map(kind => {
                const group = available.filter(o => o.target.kind === kind)
                return !!group.length && <optgroup key={kind} label={t(M[kind])}>
                  {group.map(o => <option key={targetId(o.target)} value={targetId(o.target)}>{o.label}</option>)}
                </optgroup>
              })}
            </select>
            {selected?.array && target?.kind === 'plc' && <MachineArrayIndex array={selected.array}
              testId="machine-parameter-target" value={target.variable}
              change={variable => replace(i, { kind: 'plc', variable })} />}
            {(targets.length > 1 || (draft && !target)) && <button type="button" data-testid="machine-parameter-remove-target" aria-label={t(M.removeTarget, { index })}
              onClick={() => target ? patch({ targets: targets.filter(v => v !== target) }) : setAdding(false)}><CloseIcon /></button>}
          </div>
          {numeric && (coordinate || i > 0 || target.scale !== undefined || target.offset !== undefined) && <>
            <div className="machine-parameter-fields">
              <label>{t(M.scale)}
                <MachineParameterField parameter={{ kind: 'number' }} value={target.scale ?? 1} testId="machine-parameter-scale"
                  onChange={scale => replace(i, { ...target, scale: Number(scale) })} />
              </label>
              <label>{t(M.offset)}
                <MachineParameterField parameter={{ kind: 'number' }} value={target.offset ?? 0} testId="machine-parameter-offset"
                  onChange={offset => replace(i, { ...target, offset: Number(offset) })} />
              </label>
              {coordinate && selected && <button type="button" title={t(M.keep)} data-testid="machine-parameter-keep"
                onClick={() => replace(i, { ...target, offset: coordinateOffset(selected.value, target.scale, draft.value) })}>{t(M.follow)}</button>}
            </div>
            <div className="machine-toolbar ctl-dim">
              <span>{t(M.formula)}</span>
              <output>{t(M.preview, { value: display(Number((Number(draft.default) * (target.scale ?? 1) + (target.offset ?? 0)).toPrecision(8)), selected?.unit) })}</output>
            </div>
          </>}
        </div>
      })}
      {draft && <>
        {!adding && !!unused.length && <button type="button" data-testid="machine-parameter-add-target" onClick={() => setAdding(true)}>{t(M.more)}</button>}
        <label className="machine-field">{t(M.label)}
          <input type="text" required data-testid="machine-parameter-name" value={draft.name} onChange={e => patch({ name: e.target.value })} />
        </label>
        {products && <div className="machine-field">
          <span>{t(M.allowed)}</span>
          <div className="machine-parameter-products">
            {products.map(id => <label key={id}>
              <input type="checkbox" data-testid="machine-parameter-product" value={id} checked={draft.choices?.includes(id) ?? false}
                disabled={id === draft.default || (overridden && id === initial.value)}
                onChange={e => patch({ choices: e.target.checked ? [...draft.choices ?? [], id] : draft.choices?.filter(v => v !== id) })} />
              {getPackage(id)?.name ?? id}
            </label>)}
          </div>
        </div>}
        <label className="machine-field">{t(M.default)}
          <MachineParameterField key={targetId(targets[0]!)} parameter={draft} value={draft.default} onChange={changeDefault} testId="machine-parameter-default" />
        </label>
        {overridden && <span className="ctl-dim">{t(M.unchanged, { value: display(initial.value, draft.unit) })}</span>}
        {draft.kind === 'number' && <div className="machine-parameter-fields" key={targetId(targets[0]!)}>
          <label>{t(M.min)}
            <input type="number" data-testid="machine-parameter-min" step="any" defaultValue={draft.min}
              onChange={e => patch({ min: e.target.value === '' ? undefined : e.target.valueAsNumber })} />
          </label>
          <label>{t(M.max)}
            <input type="number" data-testid="machine-parameter-max" step="any" defaultValue={draft.max}
              onChange={e => patch({ max: e.target.value === '' ? undefined : e.target.valueAsNumber })} />
          </label>
          <label>{t(M.unit)}
            <input type="text" data-testid="machine-parameter-unit" value={draft.unit ?? ''} onChange={e => patch({ unit: e.target.value || undefined })} />
          </label>
        </div>}
      </>}
      <div className="props-foot">
        <button type="button" data-testid="machine-parameter-cancel" onClick={close}>{t(M.cancel)}</button>
        <button type="submit" data-testid="machine-parameter-save" className="props-ok" disabled={adding || !draft?.name.trim()}>{t(M.save)}</button>
      </div>
    </fieldset>
  </form>
}

export function MachineParameters({ program, surface, store, locked, busy, run }: Props) {
  const [editing, setEditing] = useState<MachineParameter | 'new' | null>(null)
  const close = () => setEditing(null)
  const parameters = program.parameters ?? []
  const initial = editing && editing !== 'new' ? editing : undefined
  if (locked && !parameters.length) return null
  return <section className="machine-parameters ctl-ext">
    <div className="machine-toolbar">
      <h3 className="ctl-subhead">{t(M.title)}</h3>
      {!locked && !editing && <button type="button" data-testid="machine-parameter-add" disabled={busy} onClick={() => setEditing('new')}>{t(M.add)}</button>}
    </div>
    {!locked && <span className="ctl-dim">{t(M.intro)}</span>}
    {editing && !locked ? <ParameterEditor program={program} surface={surface} initial={initial} store={store} busy={busy} close={close}
      save={parameter => run(async () => {
        await saveMachineParameter(store, program.machineRoot, parameter, initial?.name)
        close()
      })} /> : parameters.map(p =>
      <div key={p.name} className="machine-toolbar machine-parameter-row" data-testid="machine-parameter-row" data-name={p.name}>
        <strong>{p.name}</strong>
        <span>{display(p.value, p.unit)}</span>
        <span className="ctl-dim">{t(M.targets, { count: p.targets.length })}</span>
        {!locked && <>
          <button type="button" data-testid="machine-parameter-edit" disabled={busy} onClick={() => setEditing(p)}>{t(M.edit)}</button>
          <button type="button" data-testid="machine-parameter-remove" disabled={busy}
            onClick={() => run(async () => removeMachineParameter(store, program.machineRoot, p.name))}>{t(M.remove)}</button>
        </>}
      </div>)}
  </section>
}
