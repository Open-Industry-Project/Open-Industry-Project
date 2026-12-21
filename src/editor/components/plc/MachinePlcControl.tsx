import { useEffect, useState } from 'react'
import { defineMessages, t } from '../../../core/i18n'
import { PROJECT_PLC } from '../../../core/machinePlc'
import type { EditorController } from '../../controller'
import { setIntervalOnScreen } from '../../dialogHost'

const M = defineMessages('machinePlcControl', {
  project: 'Project PLC',
  select: 'Virtual PLC',
  start: 'Start PLC',
  stop: 'Stop PLC',
  restart: 'Restart PLC',
  reset: 'Reset this controller’s memory, timers and counters and start it again. Forces stay in effect.',
  pause: 'Stop scanning this PLC and turn off its outputs. Start resumes with its memory.',
  connect: 'Reconnect network',
  disconnect: 'Disconnect network',
  offline: 'Network disconnected',
  cable: 'Interrupt communication with other PLCs. Local I/O and scans continue.',
  running: 'Running',
  stopped: 'Stopped',
  faulted: 'Faulted',
  scans: { one: '{count} scan', other: '{count} scans' },
  otherFault: 'PLC fault on {names}',
})

/** Watch can operate any virtual PLC. A machine dialog always targets the PLC assigned to its program. */
export function MachinePlcControl({ controller, name, readOnly }: {
  controller: EditorController | null
  name?: string
  readOnly: boolean
}) {
  const sim = controller?.sim
  const [all, setAll] = useState(sim?.plcState?.machinePlcs)
  const [target, setTarget] = useState('')
  useEffect(() => {
    const read = () => setAll(sim?.plcState?.machinePlcs)
    read()
    return setIntervalOnScreen(read, 150)
  }, [sim])
  if (!sim || !all?.length) return null
  const current = all.find(p => p.name === (name ?? target)) ??
    (!name && (all.find(p => p.state === 'faulted') ?? all.find(p => p.name !== PROJECT_PLC) ?? all[0]))
  if (!current) return null
  const label = (n: string) => n === PROJECT_PLC ? t(M.project) : n
  const others = all.filter(p => p !== current && p.state === 'faulted')
  const active = current.state === 'running'
  return <div className="machine-plc-control" data-testid="machine-plc-control" data-plc={current.name} data-state={current.state}
    data-connected={current.connected} data-scans={current.scans}>
    {name ? <strong>{label(name)}</strong> :
      <select data-testid="machine-plc-select" aria-label={t(M.select)} value={current.name} onChange={e => setTarget(e.target.value)}>
        {all.map(p => <option key={p.name} value={p.name}>{label(p.name)}</option>)}
      </select>}
    <strong>{t(M[current.state])}</strong>
    <span>{t(M.scans, { count: current.scans })}</span>
    {!current.connected && <strong>{t(M.offline)}</strong>}
    {!readOnly && <>
      <button type="button" className="plc-watch-btn" data-testid="machine-plc-toggle" title={active ? t(M.pause) : undefined}
        disabled={current.state === 'faulted'} onClick={() => sim.controlMachinePlc(current.name, active ? 'stop' : 'start')}>
        {t(active ? M.stop : M.start)}
      </button>
      <button type="button" className="plc-watch-btn" data-testid="machine-plc-restart" title={t(M.reset)}
        onClick={() => sim.controlMachinePlc(current.name, 'restart')}>{t(M.restart)}</button>
      <button type="button" className="plc-watch-btn" data-testid="machine-plc-network" title={current.connected ? t(M.cable) : undefined}
        onClick={() => sim.controlMachinePlc(current.name, current.connected ? 'disconnect' : 'connect')}>
        {t(current.connected ? M.disconnect : M.connect)}
      </button>
    </>}
    {current.fault && <span role="alert">{current.fault}</span>}
    {!!others.length && <span role="alert">{t(M.otherFault, { names: others.map(p => label(p.name)).join(', ') })}</span>}
  </div>
}
