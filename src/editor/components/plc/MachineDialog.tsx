import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { defineMessages, t } from '../../../core/i18n'
import { PROJECT_PLC } from '../../../core/machinePlc'
import { subtreeIds } from '../../../core/scene/hierarchy'
import { machineSignals } from '../../../core/scene/machineLayout'
import { machineParameterInputs } from '../../../plc/machineParameters'
import { portDeclarations } from '../../../plc/machineInterfaces'
import { allLinks } from '../../../plc/machineControllers'
import { machineTags } from '../../../plc/machineProgram'
import type { ProgramSurface } from '../../../plc/programSurface'
import { partDrivenInputs } from '../../../plc/wiring'
import { commandEnabled, getCommand, runCommand } from '../../commands'
import type { EditorController } from '../../controller'
import { dialogHost } from '../../dialogHost'
import {
  attachMachine, attachedProgram, availableDevicePrograms, availablePrograms, connectPorts, detachMachine, editMachine, freshName,
  importMachine, machineTable, projectPorts, selectedMachine, signalMapping, singleType, starterProgram,
  type MachineProgram, type MachineSignal,
} from '../../program/machines'
import type { EditorState, EditorStore } from '../../store/store'
import { machineVariableLabel, machineVariables } from '../../program/machineVariables'
import { trapTab, useModalKeys } from '../inspector/menu'
import { CloseIcon } from '../toolbarIcons'
import { MachinePorts } from './MachinePorts'
import { MachineParameters } from './MachineParameters'
import { MachinePlcAssignment } from './MachinePlcAssignment'
import { MachinePlcControl } from './MachinePlcControl'
import { MachineVariablePicker, SignalList, VariablePicker } from './MachineSignals'

const M = defineMessages('machineDialog', {
  title: 'Machine PLC',
  import: 'Import Machine',
  close: 'Close',
  file: 'Choose a machine file',
  fileHint: 'Import the equipment, PLC programs and internal wiring together. Each copy gets independent program memory.',
  importing: 'Checking the machine…',
  ready: 'Added {name} to this project.',
  choice: 'Program',
  new: 'New program',
  instance: 'Instance name',
  source: 'Structured Text',
  intro: 'Attach a program to {name} and its children. New programs get their own virtual PLC.',
  codeHint: 'Edit the starter program here or paste one PROGRAM with its local definitions. You can continue in the PLC editor.',
  mapping: 'Equipment I/O',
  mappingHint: 'Match each part signal to a PLC variable. These connections travel with the machine.',
  empty: 'This machine has no configured tags. You can wire parts in the Inspector.',
  attach: 'Attach program',
  edit: 'Edit program',
  detach: 'Detach',
  detachHint: 'Detaching removes this machine’s parameters, ports and port connections. The program, schedule and equipment wiring stay in this project.',
  attached: '{instance} runs {type} on {task}.',
  everyStep: 'every step',
  input: 'Input',
  output: 'Output',
  ports: 'Individual PLC connections',
  running: 'Stop the simulation to edit the program or its connections.',
  portHint: 'Connect a declared output to a declared input of the same type. Connections stay in this project.',
  noPorts: 'Declare VAR_INPUT or VAR_OUTPUT in the PLC program to connect this machine to the line.',
  available: 'Available machine I/O',
  from: 'From output',
  to: 'To input',
  connect: 'Connect',
  remove: 'Disconnect {from} from {to}',
  loading: 'Reading PLC variables…',
  working: 'Checking…',
})

type Props = {
  root: string | null
  controller: EditorController | null
  store: EditorStore
  state: EditorState
  onClose: () => void
}

type PanelProps = Pick<Props, 'store' | 'state' | 'onClose' | 'controller'> & {
  busy: boolean
  run: (fn: () => Promise<void>) => void
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function signalType(sig: MachineSignal) {
  return <span className="ctl-dim">{t(sig.direction === 'input' ? M.input : M.output)} {sig.stType}{sig.length ? `[${sig.length}]` : ''}</span>
}

function AttachPanel({ root, signals, state, store, busy, run }: PanelProps & { root: string; signals: MachineSignal[] }) {
  const table = useMemo(() => machineTable(state), [state])
  const programs = availablePrograms(table)
  const locals = availableDevicePrograms(table)
  const keyOf = (p: typeof locals[number]) => p.device + '::' + p.local
  const [starter] = useState(() => starterProgram(state, root, signals))
  const [instance, setInstance] = useState(() => freshName(starter.type + '_1', table.programs.map((p) => p.name)))
  const [source, setSource] = useState(starter.source)
  const [choice, setChoice] = useState('')
  const [overrides, setOverrides] = useState(new Map<string, string>())
  const selected = programs.find((p) => p.name === choice)
  const local = locals.find(p => keyOf(p) === choice)
  const parsed = useMemo(() => {
    try {
      return { vars: local ? machineTags(local.source, local.type) : selected ? machineTags(state.stProgram, selected.type) : machineTags(source, singleType(source)), error: '' }
    } catch (e) {
      return { vars: [], error: message(e) }
    }
  }, [source, selected, local, state.stProgram])
  const mapping = useMemo(() => signalMapping(signals, parsed.vars, overrides, choice ? undefined : starter.mapping),
    [signals, parsed.vars, overrides, choice, starter])
  const name = state.scene.parts.find((p) => p.id === root)?.name ?? root
  const attach = () => run(async () => {
    await attachMachine(store, root, local ? { device: local.device, local: local.local, name: instance }
      : selected ? { existing: selected.name } : { source, name: instance }, mapping)
  })
  return (
    <>
      <p>{t(M.intro, { name })}</p>
      <label className="machine-field">{t(M.choice)}
        <select value={choice} data-testid="machine-program" onChange={(e) => { setChoice(e.target.value); setOverrides(new Map()) }}>
          <option value="">{t(M.new)}</option>
          {locals.map(p => <option key={keyOf(p)} value={keyOf(p)}>{keyOf(p)} · {p.type}</option>)}
          {programs.map((p) => <option key={p.name} value={p.name}>{p.name} · {p.type}</option>)}
        </select>
      </label>
      {!selected && <>
        <label className="machine-field">{t(M.instance)}
          <input type="text" value={instance} data-testid="machine-instance" spellCheck={false} onChange={(e) => setInstance(e.target.value)} />
        </label>
      </>}
      {!selected && !local && <>
        <label className="ctl-subhead" htmlFor="machine-source">{t(M.source)}</label>
        <textarea id="machine-source" data-testid="machine-source" spellCheck={false} rows={10} value={source} onChange={(e) => setSource(e.target.value)} />
        <span className="ctl-dim">{t(M.codeHint)}</span>
      </>}
      {parsed.error && <span className="props-error">{parsed.error}</span>}
      <h3 className="ctl-subhead">{t(M.mapping)}</h3>
      <span className="ctl-dim">{t(signals.length ? M.mappingHint : M.empty)}</span>
      <SignalList signals={signals}>{visible => <>{visible.map(sig => (
        <label key={sig.tag} className="machine-field">
          <span><code>{sig.tag}</code> {signalType(sig)}</span>
          <VariablePicker testId="machine-map" disabled={busy} signal={sig} vars={parsed.vars} value={mapping.get(sig.tag) ?? ''}
            change={value => setOverrides(new Map(overrides).set(sig.tag, value))} />
        </label>
      ))}</>}</SignalList>
      <div className="props-foot">
        <button className="props-ok" data-testid="machine-attach" disabled={busy || !!parsed.error} onClick={attach}>{t(busy ? M.working : M.attach)}</button>
      </div>
    </>
  )
}

export function Connections({ state, store, program, busy, run, controller: runtime, device }: PanelProps & { program?: MachineProgram; device?: string }) {
  const [surface, setSurface] = useState<ProgramSurface | null>(null)
  const [error, setError] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const { controller, stProgram, stScanMs } = state
  useEffect(() => {
    let live = true
    setError('')
    setSurface(null)
    projectPorts(store.getState()).then((data) => { if (live) setSurface(data) }, (e) => { if (live) setError(message(e)) })
    return () => { live = false }
  }, [store, controller, stProgram, stScanMs])
  const links = controller?.links ?? []
  const locked = state.running || state.readOnly
  const owns = (tag: string) => program ? tag.startsWith(program.name + '.') : tag.startsWith(device + '::') ||
    controller?.programs.some(p => p.machinePlc === device && tag.startsWith(p.name + '.'))
  const direct = links.filter(link => !link.connection && (program || owns(link.from) || owns(link.to)))
  const occupied = useMemo(() => {
    const names = surface ? partDrivenInputs(state.scene.parts, new Map(surface.aliases), surface.arrayPorts) : new Set<string>()
    if (controller) for (const link of allLinks(controller)) names.add(link.to)
    for (const tag of Object.keys(machineParameterInputs(controller))) names.add(tag)
    return names
  }, [surface, state.scene.parts, controller])
  const lookup = useMemo(() => portDeclarations(surface), [surface])
  const variables = useMemo(() => machineVariables(surface, '', occupied), [surface, occupied])
  const outputs = variables.filter(v => v.direction === 'output')
  const connect = () => run(async () => {
    await connectPorts(store, [...links, { from, to }])
    setTo('')
    setFrom('')
  })
  const ports = new Map(variables.filter(v => owns(v.name)).map(v => [machineVariableLabel(v), v]))
  const source = lookup(from)
  const target = lookup(to)
  const validFrom = source?.direction === 'output'
  const localFrom = owns(from)
  const targets = validFrom ? variables.filter(v => v.direction === 'input' && (localFrom || owns(v.name)) && v.type === source.type) : []
  const validTo = target?.direction === 'input' && !occupied.has(to) && (localFrom || owns(to)) && target.type === source?.type
  return <>
    {error ? <span className="props-error">{error}</span> : !surface && <span>{t(M.loading)}</span>}
    {program && <MachineParameters key={program.machineRoot} program={program} surface={surface} store={store} locked={locked} busy={busy} run={run} />}
    {program && <MachinePorts program={program} state={state} store={store} runtime={runtime} busy={busy} run={run} surface={surface} />}
    {(!locked || direct.length > 0) && <>
      <h3 className="ctl-subhead">{t(M.ports)}</h3>
      <span className="ctl-dim">{t(M.portHint)}</span>
    </>}
    {direct.map((l) => (
      <div key={l.to} className="machine-connection">
        <code>{l.from} → {l.to}</code>
        {!locked && <button aria-label={t(M.remove, { from: l.from, to: l.to })} disabled={busy} onClick={() => run(() => connectPorts(store, links.filter((item) => item !== l)))}>
          <CloseIcon />
        </button>}
      </div>
    ))}
    {surface && !locked && <>
      {ports.size > 0 ? <SignalList signals={[...ports.keys()]}>{visible => <div className="machine-signals" aria-label={t(M.available)}>
        {visible.map((tag) => <div key={tag}>
          <span className="ctl-dim">{t(ports.get(tag)!.direction === 'input' ? M.input : M.output)} {ports.get(tag)!.type}</span>
          <code>{tag}</code>
        </div>)}
      </div>}</SignalList> : !links.length && <span className="ctl-dim">{t(M.noPorts)}</span>}
      <div className="machine-connection">
        <MachineVariablePicker testId="machine-from" choices={outputs} value={from} label={t(M.from)} disabled={busy}
          change={name => { setFrom(name); setTo('') }} />
        <span aria-hidden="true">→</span>
        <MachineVariablePicker testId="machine-to" choices={targets} value={to} label={t(M.to)} disabled={busy || !validFrom} change={setTo} />
        <button data-testid="machine-connect" disabled={busy || !validFrom || !validTo} onClick={connect}>{t(M.connect)}</button>
      </div>
    </>}
  </>
}

function AttachedPanel(props: PanelProps & { program: MachineProgram; signals: MachineSignal[] }) {
  const { program, store, signals, run, busy, onClose } = props
  const device = props.state.controller?.devices?.find(d => d.name === program.machinePlc)
  const local = device?.programs.find(p => p.binding === program.name)
  const locked = props.state.running || props.state.readOnly
  return <>
    <p>{t(M.attached, { instance: program.name, type: program.type, task: local?.task ?? program.task ?? t(M.everyStep) })}</p>
    {props.state.running
      ? <MachinePlcControl controller={props.controller} name={program.machinePlc ?? PROJECT_PLC} readOnly={props.state.readOnly} />
      : <MachinePlcAssignment {...props} />}
    {props.state.running && <span className="ctl-dim">{t(M.running)}</span>}
    {/* A package edit can change the default input writer without replacing any scene parts. */}
    <Connections key={props.state.packageRev} {...props} />
    <h3 className="ctl-subhead">{t(M.mapping)}</h3>
    {signals.length ? <SignalList signals={signals}>{visible => <div className="machine-signals">
      {visible.map((sig) => <div key={sig.tag}>
        {signalType(sig)}
        <code>{sig.tag}</code>
      </div>)}
    </div>}</SignalList> : <span className="ctl-dim">{t(M.empty)}</span>}
    {!locked && <>
      <div className="props-foot">
        <button title={t(M.detachHint)} disabled={busy} onClick={() => run(async () => { detachMachine(store, program.machineRoot); onClose() })}>{t(M.detach)}</button>
        <button className="props-ok" data-testid="machine-edit" disabled={busy} onClick={() => { editMachine(store, program.type, program.machinePlc); onClose() }}>{t(M.edit)}</button>
        <button data-testid="machine-export" disabled={busy || !commandEnabled('file.exportMachine')} onClick={() => runCommand('file.exportMachine')}>{getCommand('file.exportMachine')?.label}</button>
      </div>
      <span className="ctl-dim">{t(M.detachHint)}</span>
    </>}
  </>
}

export default function MachineDialog({ store, state, controller, root: initialRoot, onClose }: Props): ReactElement {
  const ref = useRef<HTMLDivElement>(null)
  const [host] = useState(dialogHost)
  const [root, setRoot] = useState(initialRoot)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const close = () => { if (!busy) onClose() }
  useModalKeys(close, (e) => { if (ref.current) trapTab(ref.current, e) })
  const run = (fn: () => Promise<void>) => {
    setBusy(true)
    setError('')
    void fn().catch((e) => setError(message(e))).finally(() => setBusy(false))
  }
  const load = (file: File) => run(async () => {
    const p = await importMachine(store, new Uint8Array(await file.arrayBuffer()))
    const selected = store.getState().selectedIds[0] ?? p.machineRoot
    controller?.focusPress(subtreeIds(store.getState().scene.parts, [selected]), [selected])
    if (selected === p.machineRoot) setRoot(p.machineRoot)
    else onClose()
  })
  const current = root ? attachedProgram(state, root) : undefined
  const selected = useMemo(() => {
    try {
      return { signals: root ? machineSignals(selectedMachine(state, root)) : [], error: '' }
    } catch (e) {
      return { signals: [], error: message(e) }
    }
  }, [root, state])
  const title = t(root ? M.title : M.import)
  const props = { store, state, controller, run, busy, onClose, signals: selected.signals }
  const locked = state.running || state.readOnly
  return createPortal(
    <div className="author-backdrop" onPointerDown={close} onClick={(e) => e.stopPropagation()}>
      <div ref={ref} className="author-dialog controller-dialog machine-dialog" role="dialog" aria-busy={busy} aria-label={title} data-testid="machine-dialog" onPointerDown={(e) => e.stopPropagation()}>
        <div className="author-head">
          <h2>{title}</h2>
          <button className="author-close" disabled={busy} aria-label={t(M.close)} onClick={close}><CloseIcon /></button>
        </div>
        <div className="controller-dialog-body ctl-ext">
          {!root ? <>
            <p>{t(M.fileHint)}</p>
            <label>{t(M.file)} <input data-testid="machine-file" type="file" accept=".oipmachine" disabled={busy || locked} onChange={(e) => {
              const file = e.target.files?.[0]
              e.target.value = ''
              if (file) load(file)
            }} /></label>
            {busy && <span>{t(M.importing)}</span>}
          </> : current ? <>
            {!initialRoot && <strong role="status">{t(M.ready, { name: current.name })}</strong>}
            <AttachedPanel {...props} program={current} />
          </> : !locked && !selected.error && <AttachPanel {...props} root={root} />}
          {(error || selected.error) && <div className="props-error machine-alert" role="alert">{error || selected.error}</div>}
        </div>
      </div>
    </div>, host,
  )
}
