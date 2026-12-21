import { useEffect, useMemo, useState } from 'react'
import type { MachineEndpoint, MachinePort } from '../../../core/controller'
import { defineMessages, t } from '../../../core/i18n'
import { MAX_MACHINE_DELAY_MS } from '../../../core/machinePlc'
import { portDeclarations } from '../../../plc/machineInterfaces'
import type { ProgramSurface } from '../../../plc/programSurface'
import type { EditorController } from '../../controller'
import {
  connectMachines, disconnectMachines, interfaceIssues, previewMachines,
  removeMachinePort, saveMachinePort, type MachineJoin,
} from '../../program/machineInterfaces'
import { attachedProgram, type MachineProgram } from '../../program/machines'
import { formatPlcValue } from '../../program/plcFormatValue'
import type { EditorState, EditorStore } from '../../store/store'
import { MachinePortEditor } from './MachinePortEditor'
import { MachinePortPreview } from './MachinePortPreview'

const M = defineMessages('machinePorts', {
  title: 'Machine ports',
  hint: 'Add a physical connection point, a group of PLC signals or both. Port definitions travel with the machine.',
  new: 'Add port',
  edit: 'Edit',
  remove: 'Remove',
  select: 'Machine port',
  open: 'Connect ports',
  physical: 'Align equipment',
  logical: 'Wire PLC signals',
  disconnect: 'Disconnect',
  join: 'Connect',
  cancel: 'Cancel',
  from: 'Source output for {input}',
  choose: 'Select output',
  mappings: 'Proposed PLC wiring',
  restore: 'Reset mappings',
  apply: 'The selected machine stays in place. {name} moves as one assembly.',
  notes: 'Signals on one PLC use the previous scan. Separate PLCs exchange outputs at simulation step boundaries.',
  delay: 'Extra network delay (ms)',
  latency: 'Network delay of {ms} ms each way',
  peer: 'Other machine',
  peerPort: 'Other port',
  none: 'Create a port on another machine to connect them.',
  issues: 'Connection issues',
  connected: 'Machine connections',
  aligned: 'Physical',
  wired: 'PLC',
  both: 'Physical and PLC',
  available: 'The selected ports are compatible.',
  width: 'Width {width} m',
  products: 'Products — {names}',
  in: 'Infeed',
  out: 'Outfeed',
  twoWay: 'Bidirectional',
  input: 'Input',
  output: 'Output',
  live: 'Live PLC signals',
})

type Props = {
  program: MachineProgram
  state: EditorState
  store: EditorStore
  runtime: EditorController | null
  busy: boolean
  run: (fn: () => Promise<void>) => void
  surface: ProgramSurface | null
}

function Issues({ issues }: { issues: string[] }) {
  if (!issues.length) return null
  return <ul className="machine-issues" aria-label={t(M.issues)} data-testid="machine-port-issues">
    {issues.map((issue, i) => <li key={i}>{issue}</li>)}
  </ul>
}

function Signals({ program, port, surface, runtime, running }: Pick<Props, 'program' | 'surface' | 'runtime'> & { port: MachinePort; running: boolean }) {
  const [watch, setWatch] = useState<EditorController['plcWatch']>(null)
  const lookup = useMemo(() => portDeclarations(surface), [surface])
  useEffect(() => {
    if (!running || !runtime || !port.signals?.length) return
    const sample = () => setWatch(runtime.plcWatch)
    sample()
    const timer = window.setInterval(sample, 150)
    return () => window.clearInterval(timer)
  }, [running, runtime, port])
  if (!port.signals?.length) return null
  return <div className="machine-port-signals">
    {running && <strong>{t(M.live)}</strong>}
    {port.signals.map((signal) => {
      const tag = program.name + '.' + signal.variable
      const info = lookup(tag)
      const value = running ? watch?.[tag] : undefined
      return <div key={signal.name}>
        <code>{signal.name}</code>
        <span className="ctl-dim">{info && t(M[info.direction])} {info?.type}</span>
        <code>{tag}</code>
        {running && <output data-testid="machine-live-value" data-tag={tag} data-high={value === true}>
          {value === undefined ? '—' : formatPlcValue(value, info?.type, 40)}
        </output>}
      </div>
    })}
  </div>
}

type Side = { program: MachineProgram; port: MachinePort }

function Pairing({ a, b, state, surface, run, store, busy, close }: Props & { a: Side; b: Side; close: () => void }) {
  const mayAlign = !!(a.port.physical && b.port.physical)
  const mayWire = !!(a.port.signals?.length && b.port.signals?.length)
  const [physical, setPhysical] = useState(mayAlign)
  const [logical, setLogical] = useState(mayWire)
  const networked = (a.program.machinePlc ?? null) !== (b.program.machinePlc ?? null)
  const [delay, setDelay] = useState('0')
  const [mappings, setMappings] = useState<MachineJoin['mappings']>()
  const endpoint = (s: Side) => ({ root: s.program.machineRoot, port: s.port.name })
  const request: MachineJoin = { a: endpoint(a), b: endpoint(b), physical, logical,
    ...(logical && mappings ? { mappings } : {}),
    ...(logical && networked && Number(delay) !== 0 ? { delayMs: Number(delay) } : {}) }
  const preview = previewMachines(state, surface, request)
  const lookup = useMemo(() => portDeclarations(surface), [surface])
  const tags = (s: Side) => {
    const signals = (s.port.signals ?? []).map(sig => {
      const tag = s.program.name + '.' + sig.variable
      return { tag, ...lookup(tag) }
    })
    return { inputs: signals.filter(v => v.direction === 'input'), outputs: signals.filter(v => v.direction === 'output') }
  }
  const left = tags(a), right = tags(b)
  const byInput = new Map(preview.links.map(l => [l.to, l.from]))
  const map = (target: typeof left, source: typeof left) => target.inputs.map(({ tag: to, type }) => {
    const from = byInput.get(to) ?? ''
    return <div className="machine-connection" key={to}>
      <select aria-label={t(M.from, { input: to })} data-testid="machine-join-map" value={from} onChange={(e) => {
        const next = preview.links.filter((l) => l.to !== to).map(({ from, to }) => ({ from, to }))
        if (e.target.value) next.push({ from: e.target.value, to })
        setMappings(next)
      }}>
        <option value="">{t(M.choose)}</option>
        {source.outputs.map(v => <option key={v.tag} value={v.tag}>{v.tag} · {v.type}</option>)}
      </select>
      <span aria-hidden="true">→</span>
      <code>{to} · {type}</code>
    </div>
  })
  const view = (s: Side) => ({ root: s.program.machineRoot, name: s.program.name, port: s.port })
  return <>
    <div className="ctl-ext-row">
      <label><input data-testid="machine-join-physical" type="checkbox" disabled={!mayAlign} checked={physical} onChange={(e) => setPhysical(e.target.checked)} /> {t(M.physical)}</label>
      <label><input data-testid="machine-join-logical" type="checkbox" disabled={!mayWire} checked={logical} onChange={(e) => setLogical(e.target.checked)} /> {t(M.logical)}</label>
    </div>
    {physical && <>
      <span className="ctl-dim">{t(M.apply, { name: b.program.name })}</span>
      <MachinePortPreview parts={state.scene.parts} a={view(a)} b={view(b)} after={preview.parts === state.scene.parts ? undefined : preview.parts} />
    </>}
    {logical && <>
      {networked && <label className="machine-field">{t(M.delay)}
        <input type="number" data-testid="machine-join-delay" value={delay} min={0} max={MAX_MACHINE_DELAY_MS}
          onChange={e => setDelay(e.target.value)} />
      </label>}
      <div className="machine-toolbar">
        <strong>{t(M.mappings)}</strong>
        {mappings && <button onClick={() => setMappings(undefined)}>{t(M.restore)}</button>}
      </div>
      {map(right, left)}
      {map(left, right)}
      <span className="ctl-dim">{t(M.notes)}</span>
    </>}
    {surface && (preview.issues.length ? <Issues issues={preview.issues} /> : <span role="status">{t(M.available)}</span>)}
    <div className="props-foot">
      <button onClick={close}>{t(M.cancel)}</button>
      <button className="props-ok" data-testid="machine-join-apply" disabled={busy || !surface || !!preview.issues.length}
        onClick={() => run(async () => { await connectMachines(store, request); close() })}>{t(M.join)}</button>
    </div>
  </>
}

function JoinEditor(props: Props & { port: MachinePort; close: () => void }) {
  const { program, port, state, close } = props
  const peers = state.controller?.programs.filter((p): p is MachineProgram =>
    !!p.machineRoot && p.machineRoot !== program.machineRoot && !!p.type && !!p.ports?.length) ?? []
  const [root, setRoot] = useState('')
  const [name, setName] = useState('')
  const peer = peers.find((p) => p.machineRoot === root) ?? peers[0]
  const target = peer?.ports?.find((p) => p.name === name) ?? peer?.ports?.[0]
  if (!peer || !target) return <div className="machine-toolbar"><span>{t(M.none)}</span><button onClick={close}>{t(M.cancel)}</button></div>
  return <>
    <label className="machine-field">{t(M.peer)}
      <select data-testid="machine-join-root" value={peer.machineRoot} onChange={(e) => { setRoot(e.target.value); setName('') }}>
        {peers.map((p) => <option key={p.machineRoot} value={p.machineRoot}>{p.name}</option>)}
      </select>
    </label>
    <label className="machine-field">{t(M.peerPort)}
      <select data-testid="machine-join-port" value={target.name} onChange={(e) => setName(e.target.value)}>
        {peer.ports?.map((p) => <option key={p.name}>{p.name}</option>)}
      </select>
    </label>
    <Pairing key={JSON.stringify([peer.machineRoot, target.name])} {...props} a={{ program, port }} b={{ program: peer, port: target }} />
  </>
}

export function MachinePorts(props: Props) {
  const { state, program, busy, store, run, runtime, surface } = props
  const root = program.machineRoot
  const ports = program.ports ?? []
  const [name, select] = useState('')
  const [mode, setMode] = useState<'show' | 'add' | 'edit' | 'join'>('show')
  const port = ports.find((p) => p.name === name) ?? ports[0]
  const locked = state.running || state.readOnly
  const editing = !locked && (mode === 'add' || (mode === 'edit' && port))
  const joining = !locked && mode === 'join' && port
  const connections = state.controller?.connections?.filter((c) => c.a.root === root || c.b.root === root) ?? []
  const display = (end: MachineEndpoint) => (attachedProgram(state, end.root)?.name ?? end.root) + '.' + end.port
  const close = () => setMode('show')
  const save = (next: MachinePort) => run(async () => {
    await saveMachinePort(store, root, next, mode === 'edit' ? port?.name : undefined)
    select(next.name)
    close()
  })
  const issues = surface ? interfaceIssues(state, surface) : []
  return <section className="machine-ports ctl-ext">
    <div className="machine-toolbar">
      <h3 className="ctl-subhead">{t(M.title)}</h3>
      {!locked && !editing && !joining && <button data-testid="machine-port-add" disabled={busy} onClick={() => setMode('add')}>{t(M.new)}</button>}
    </div>
    {!ports.length && !editing && <span className="ctl-dim">{t(M.hint)}</span>}
    {editing ? <MachinePortEditor program={program} initial={mode === 'edit' ? port : undefined} busy={busy} parts={state.scene.parts} surface={surface} save={save} cancel={close} /> :
      port && <>
        <div className="machine-toolbar">
          <select data-testid="machine-port-select" value={port.name} aria-label={t(M.select)} disabled={busy}
            onChange={(e) => select(e.target.value)}>
            {ports.map((p) => <option key={p.name}>{p.name}</option>)}
          </select>
          {!locked && !joining && <>
            <button data-testid="machine-port-edit" disabled={busy} onClick={() => setMode('edit')}>{t(M.edit)}</button>
            <button data-testid="machine-port-remove" disabled={busy} onClick={() => run(async () => removeMachinePort(store, root, port.name))}>{t(M.remove)}</button>
            <button data-testid="machine-join-open" disabled={busy || !surface} onClick={() => setMode('join')}>{t(M.open)}</button>
          </>}
        </div>
        {joining ? <JoinEditor key={port.name} {...props} port={port} close={close} /> : <>
          <div className="ctl-ext-row ctl-dim">
            {port.physical && <>
              <span>{t(port.physical.direction === 'in' ? M.in : port.physical.direction === 'out' ? M.out : M.twoWay)}</span>
              <code>{port.physical.kind}</code>
              {port.physical.width !== undefined && <span>{t(M.width, { width: port.physical.width })}</span>}
              {!!port.physical.products?.length && <span>{t(M.products, { names: port.physical.products.join(', ') })}</span>}
            </>}
            {port.protocol && <code>{port.protocol}</code>}
          </div>
          <MachinePortPreview parts={state.scene.parts} a={{ root, name: program.name, port }} />
          <Signals program={program} runtime={runtime} surface={surface} port={port} running={state.running} />
        </>}
      </>}
    {connections.length > 0 && <h3 className="ctl-subhead">{t(M.connected)}</h3>}
    {connections.map((c) => <div key={c.id} data-testid="machine-connection" className="machine-joined">
      <div className="machine-toolbar">
        <strong>{display(c.a)} ↔ {display(c.b)}</strong>
        <span className="ctl-dim">{t(c.logical ? c.physical ? M.both : M.wired : M.aligned)}</span>
        {!locked && <button data-testid="machine-disconnect" disabled={busy} onClick={() => run(async () => disconnectMachines(store, c.id))}>{t(M.disconnect)}</button>}
      </div>
      {!!c.delayMs && <span className="ctl-dim">{t(M.latency, { ms: c.delayMs })}</span>}
      {state.controller?.links?.filter((l) => l.connection === c.id).map((l) => <code key={l.to}>{l.from} → {l.to}</code>)}
    </div>)}
    {!joining && <Issues issues={issues} />}
  </section>
}
