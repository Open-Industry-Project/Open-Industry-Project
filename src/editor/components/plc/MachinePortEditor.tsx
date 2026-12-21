import { useState } from 'react'
import type { MachinePort } from '../../../core/controller'
import { defineMessages, t } from '../../../core/i18n'
import { DEG } from '../../../core/parts/partGeometry'
import type { Vec3 } from '../../../core/rig/rigPose'
import { subtreeIds } from '../../../core/scene/hierarchy'
import { suggestPhysicalPort } from '../../../core/scene/machinePorts'
import type { PartInstance } from '../../../core/types'
import type { ProgramSurface } from '../../../plc/programSurface'
import { portDeclarations } from '../../../plc/machineInterfaces'
import { materialTransferSignals } from '../../program/machineInterfaces'
import { machineVariableLabel, machineVariables } from '../../program/machineVariables'
import type { MachineProgram } from '../../program/machines'
import { CloseIcon } from '../toolbarIcons'
import { MachinePortPreview } from './MachinePortPreview'
import { MachineVariablePicker } from './MachineSignals'

const M = defineMessages('machinePortEditor', {
  name: 'Port name',
  physical: 'Physical port',
  logical: 'PLC interface',
  anchor: 'Reference part',
  direction: 'Transfer direction',
  in: 'Infeed',
  out: 'Outfeed',
  both: 'Bidirectional',
  fit: 'Fit to part',
  frame: 'Offsets use the reference part’s axes. Point +X out of the machine. Fit to part uses the selected transfer face.',
  position: 'Offset (m)',
  rotation: 'Rotation (°)',
  width: 'Width (m)',
  kind: 'Connection type',
  products: 'Products, comma separated',
  any: 'Any',
  protocol: 'Interface',
  material: 'Material transfer',
  custom: 'Custom',
  identifier: 'Protocol ID (optional)',
  nameSignal: 'Signal name',
  peer: 'Peer signal',
  same: 'Same name',
  variable: 'PLC variable',
  add: 'Add signal',
  remove: 'Remove signal',
  role: 'Transfer role',
  input: 'Input',
  output: 'Output',
  io: 'Select declared PLC inputs and outputs. The other machine matches signal names unless you specify a peer.',
  transfer: 'Bind the four BOOL signals. The PLC program controls the transfer sequence.',
  save: 'Save port',
  cancel: 'Cancel',
})

type Physical = NonNullable<MachinePort['physical']>
type Signal = NonNullable<MachinePort['signals']>[number]

function VectorFields({ rotation, value, update }: { rotation?: boolean; value: Vec3; update: (v: Vec3) => void }) {
  const scale = rotation ? DEG : 1
  return <div className="machine-field">
    <span>{t(rotation ? M.rotation : M.position)}</span>
    <div className="machine-vector">
      {(['X', 'Y', 'Z'] as const).map((axis, i) => <label key={axis}>
        {axis}
        <input type="number" required step="any" data-testid={`machine-port-${rotation ? 'rotation' : 'position'}-${axis}`}
          defaultValue={Number((value[i]! / scale).toFixed(6))} onChange={(e) => {
            const next: Vec3 = [...value]
            next[i] = e.currentTarget.valueAsNumber * scale
            if (Number.isFinite(next[i])) update(next)
          }} />
      </label>)}
    </div>
  </div>
}

type Props = {
  program: MachineProgram
  parts: PartInstance[]
  surface: ProgramSurface | null
  initial?: MachinePort
  busy: boolean
  save: (port: MachinePort) => void
  cancel: () => void
}

export function MachinePortEditor({ program, parts, surface, initial, busy, save, cancel }: Props) {
  const root = program.machineRoot
  const ids = new Set(subtreeIds(parts, [root]))
  const equipment = parts.filter((p) => ids.has(p.id))
  const [name, setName] = useState(initial?.name ?? '')
  const [physical, setPhysical] = useState(!initial || !!initial.physical)
  const [logical, setLogical] = useState(!!initial?.signals?.length)
  const [geometry, setGeometry] = useState<Physical>(() => initial?.physical ??
    suggestPhysicalPort(parts, root, equipment.find((p) => p.type === 'part')?.id ?? root, 'out'))
  const [fitId, setFitId] = useState(0)
  const [products, setProducts] = useState(geometry.products?.join(', ') ?? '')
  const [transfer, setTransfer] = useState(initial?.protocol === 'material-transfer')
  const [protocol, setProtocol] = useState(transfer ? '' : initial?.protocol ?? '')
  const [custom, setCustom] = useState<Signal[]>(() => !transfer && initial?.signals ? initial.signals : [{ name: '', variable: '' }])
  const [bindings, setBindings] = useState(() => new Map(transfer ? initial?.signals?.map((s) => [s.name, s.variable]) : []))
  const [role, setRole] = useState(() => {
    const request = initial?.signals?.find((s) => s.name === 'TransferRequest')
    return request && portDeclarations(surface)(program.name + '.' + request.variable)?.direction === 'input' ? 'in' : 'out'
  })
  const direction = physical ? geometry.direction : role
  const required = materialTransferSignals(direction === 'in' ? 'in' : 'out')
  const fit = (anchor: string, dir: Physical['direction']) => {
    const suggested = suggestPhysicalPort(parts, root, anchor, dir === 'in' ? 'in' : 'out')
    setGeometry({ ...suggested, direction: dir })
    setFitId((id) => id + 1)
  }
  const prefix = program.name + '.'
  const settings = new Set(program.parameters?.flatMap(p => p.targets.flatMap(target =>
    target.kind === 'plc' ? [prefix + target.variable] : [])))
  const variables = machineVariables(surface, prefix, settings)
  const candidates = (i: number) => transfer ? variables.filter((v) => v.type === 'BOOL' && v.direction === required[i]?.direction) : variables
  const signals = transfer ? required.map(({ name }, i): Signal => {
    const options = candidates(i)
    const same = (v: string) => v.toUpperCase() === name.toUpperCase()
    const variable = bindings.get(name) ?? options.find(v => same(v.name))?.name
    return { name, variable: variable ?? '' }
  }) : custom
  const changeSignal = (index: number, patch: Partial<Signal>) => setCustom(custom.map((s, i) => i === index ? { ...s, ...patch } : s))
  const port: MachinePort = { name: name.trim() }
  if (physical) {
    const accepted = products.split(',').map((p) => p.trim()).filter(Boolean)
    const { products: _old, ...pose } = geometry
    port.physical = { ...pose, kind: pose.kind.trim(), ...(accepted.length ? { products: accepted } : {}) }
  }
  if (logical) {
    port.signals = signals.map((s) => ({ name: s.name.trim(), variable: s.variable, ...(s.peer?.trim() ? { peer: s.peer.trim() } : {}) }))
    if (transfer || protocol.trim()) port.protocol = transfer ? 'material-transfer' : protocol.trim()
  }
  return <form className="machine-port-edit" onSubmit={(e) => { e.preventDefault(); save(port) }}>
    <fieldset className="ctl-ext" disabled={busy}>
      <label className="machine-field">{t(M.name)}
        <input data-testid="machine-port-name" type="text" required value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <div className="ctl-ext-row">
        <label><input data-testid="machine-port-physical" type="checkbox" checked={physical} onChange={(e) => setPhysical(e.target.checked)} /> {t(M.physical)}</label>
        <label><input data-testid="machine-port-logical" type="checkbox" checked={logical} onChange={(e) => setLogical(e.target.checked)} /> {t(M.logical)}</label>
      </div>
      {physical && <>
        <label className="machine-field">{t(M.anchor)}
          <select data-testid="machine-port-anchor" value={geometry.anchor ?? root} onChange={(e) => fit(e.target.value, geometry.direction)}>
            {equipment.map((p) => <option key={p.id} value={p.id}>{p.name ? `${p.name} · ${p.id}` : p.id}</option>)}
          </select>
        </label>
        <div className="machine-field">
          <label htmlFor="machine-port-direction">{t(M.direction)}</label>
          <div className="machine-connection">
            <select id="machine-port-direction" data-testid="machine-port-direction" value={geometry.direction}
              onChange={(e) => fit(geometry.anchor ?? root, e.target.value as Physical['direction'])}>
              <option value="in">{t(M.in)}</option>
              <option value="out">{t(M.out)}</option>
              <option value="both">{t(M.both)}</option>
            </select>
            <button type="button" data-testid="machine-port-fit" onClick={() => fit(geometry.anchor ?? root, geometry.direction)}>{t(M.fit)}</button>
          </div>
        </div>
        <span className="ctl-dim">{t(M.frame)}</span>
        <div key={fitId} className="ctl-ext">
          <VectorFields value={geometry.position} update={(position) => setGeometry({ ...geometry, position })} />
          <VectorFields rotation value={geometry.rotation} update={(rotation) => setGeometry({ ...geometry, rotation })} />
          <label className="machine-field">{t(M.width)}
            <input data-testid="machine-port-width" type="number" min="0" step="any" placeholder={t(M.any)} defaultValue={geometry.width}
              onChange={(e) => {
                const { width: _old, ...rest } = geometry
                setGeometry(e.target.value ? { ...rest, width: e.target.valueAsNumber } : rest)
              }} />
          </label>
        </div>
        <label className="machine-field">{t(M.kind)}
          <input type="text" required data-testid="machine-port-kind" value={geometry.kind} onChange={(e) => setGeometry({ ...geometry, kind: e.target.value })} />
        </label>
        <label className="machine-field">{t(M.products)}
          <input type="text" data-testid="machine-port-products" placeholder={t(M.any)} value={products} onChange={(e) => setProducts(e.target.value)} />
        </label>
        <MachinePortPreview parts={parts} a={{ root, name: program.name, port }} />
      </>}
      {logical && <>
        <label className="machine-field">{t(M.protocol)}
          <select data-testid="machine-port-protocol" value={transfer ? 'material-transfer' : 'custom'} onChange={(e) => setTransfer(e.target.value === 'material-transfer')}>
            <option value="custom">{t(M.custom)}</option>
            <option value="material-transfer">{t(M.material)}</option>
          </select>
        </label>
        {!transfer && <label className="machine-field">{t(M.identifier)}
          <input type="text" data-testid="machine-port-protocol-id" value={protocol} onChange={(e) => setProtocol(e.target.value)} />
        </label>}
        {transfer && !physical && <label className="machine-field">{t(M.role)}
          <select data-testid="machine-port-role" value={role} onChange={(e) => setRole(e.target.value)}>
            <option value="in">{t(M.in)}</option>
            <option value="out">{t(M.out)}</option>
          </select>
        </label>}
        <span className="ctl-dim">{t(transfer ? M.transfer : M.io)}</span>
        {signals.map((sig, i) => <div key={i} className={transfer ? 'machine-field' : 'machine-signal-edit'}>
          {transfer ? <span><code>{sig.name}</code> <span className="ctl-dim">{t(required[i]?.direction === 'input' ? M.input : M.output)}</span></span> :
            <input data-testid="machine-port-signal" type="text" required aria-label={t(M.nameSignal)} placeholder={t(M.nameSignal)} value={sig.name} onChange={(e) => changeSignal(i, { name: e.target.value })} />}
          <MachineVariablePicker testId="machine-port-variable" label={t(M.variable)} value={sig.variable} choices={candidates(i)}
            describe={v => machineVariableLabel(v) + ' · ' + t(v.direction === 'input' ? M.input : M.output) + ' ' + v.type}
            change={variable => transfer ? setBindings(new Map(bindings).set(sig.name, variable)) :
              changeSignal(i, { variable, name: !sig.name || sig.name === sig.variable ? variable : sig.name })} />
          {!transfer && <>
            <input type="text" data-testid="machine-port-peer" aria-label={t(M.peer)} placeholder={t(M.same)} value={sig.peer ?? ''} onChange={(e) => changeSignal(i, { peer: e.target.value })} />
            <button type="button" aria-label={t(M.remove)} onClick={() => setCustom(custom.filter((_, j) => i !== j))}><CloseIcon /></button>
          </>}
        </div>)}
        {!transfer && <button type="button" data-testid="machine-port-add-signal" onClick={() => setCustom([...custom, { name: '', variable: '' }])}>{t(M.add)}</button>}
      </>}
      <div className="props-foot">
        <button type="button" onClick={cancel}>{t(M.cancel)}</button>
        <button className="props-ok" type="submit" data-testid="machine-port-save"
          disabled={(!logical && !physical) || (logical && (!surface || !signals.length))}>{t(M.save)}</button>
      </div>
    </fieldset>
  </form>
}
