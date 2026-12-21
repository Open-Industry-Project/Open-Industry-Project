import { useState } from 'react'
import { defineMessages, t } from '../../../core/i18n'
import { freshMachinePlc, setMachinePlc, type MachineProgram } from '../../program/machines'
import type { EditorState, EditorStore } from '../../store/store'

const M = defineMessages('machinePlcAssignment', {
  label: 'Controller',
  project: 'Project PLC',
  new: 'New virtual PLC…',
  create: 'Assign',
  name: 'Virtual PLC name',
  cancel: 'Cancel',
  share: 'This PLC also runs {programs}. Stopping it affects all of them.',
  own: 'This machine has its own PLC. Its memory and scan schedule are independent.',
  onProject: 'The project PLC runs this machine with the line program.',
  interval: '{task} every {ms} ms',
})

interface Props {
  program: MachineProgram
  state: EditorState
  store: EditorStore
  busy: boolean
  run: (fn: () => Promise<void>) => void
}

export function MachinePlcAssignment({ program, state, store, busy, run }: Props) {
  const table = state.controller!
  const [name, setName] = useState<string | null>(null)
  const controllers = [...new Set([...table.devices?.map(d => d.name) ?? [], ...table.programs.flatMap(p => p.machinePlc ? [p.machinePlc] : [])])]
  const peers = table.programs.filter(p => p !== program && program.machinePlc && p.machinePlc === program.machinePlc)
  const device = table.devices?.find(d => d.name === program.machinePlc)
  const local = device?.programs.find(p => p.binding === program.name)
  const task = (device ?? table).tasks.find(q => q.name.toLowerCase() === (local ?? program).task?.toLowerCase())
  const assign = (plc: string | null) => run(async () => {
    await setMachinePlc(store, program.machineRoot, plc)
    setName(null)
  })
  return <section className="ctl-ext">
    <div className="machine-toolbar">
      <label className="machine-field">{t(M.label)}
        <select data-testid="machine-plc-assignment" value={name !== null ? '$new' : program.machinePlc ?? ''}
          disabled={busy || state.readOnly} onChange={e => {
            if (e.target.value === '$new') setName(freshMachinePlc(table, program.name))
            else assign(e.target.value || null)
          }}>
          <option value="">{t(M.project)}</option>
          {controllers.map(n => <option key={n} value={n}>{n}</option>)}
          <option value="$new">{t(M.new)}</option>
        </select>
      </label>
      {task && <span className="ctl-dim">{t(M.interval, { task: task.name, ms: task.intervalMs })}</span>}
    </div>
    {name !== null ? <div className="machine-toolbar">
      <input type="text" data-testid="machine-plc-name" aria-label={t(M.name)} maxLength={32} value={name}
        onChange={e => setName(e.target.value)} disabled={busy} />
      <button data-testid="machine-plc-assign" disabled={busy || !name.trim()} onClick={() => assign(name.trim())}>{t(M.create)}</button>
      <button disabled={busy} onClick={() => setName(null)}>{t(M.cancel)}</button>
    </div> : <span className="ctl-dim">{!program.machinePlc ? t(M.onProject) : peers.length
      ? t(M.share, { programs: peers.map(p => p.name).join(', ') }) : t(M.own)}</span>}
  </section>
}
