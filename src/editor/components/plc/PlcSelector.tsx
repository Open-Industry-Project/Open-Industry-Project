import { lazy, Suspense, useImperativeHandle, useState, type Ref } from 'react'
import { defineMessages, t } from '../../../core/i18n'
import type { EditorState, EditorStore } from '../../store/store'
import type { EditorController } from '../../controller'
import { getCommand, runCommand } from '../../commands'
import { changePlcName, createPlc, selectPlc, separatePlc, type ProgramStore } from '../../program/plcDocuments'
import { MachinePlcControl } from './MachinePlcControl'

const Connections = lazy(() => import('./MachineDialog').then(m => ({ default: m.Connections })))

const M = defineMessages('plcSelector', {
  select: 'PLC to edit', project: 'Project PLC', add: 'New PLC', properties: 'PLC settings',
  rename: 'Rename', remove: 'Remove PLC', cancel: 'Cancel', name: 'PLC name', create: 'Create PLC',
  convert: 'Separate {name} into its own PLC document', export: 'Export ST', xml: 'Export XML',
  discard: 'Remove {name} and its programs?', unbound: 'This PLC has no machine assignment.',
  mappings: 'Machine assignments', inputs: 'Signal links', close: 'Close', local: '{program} on {task}',
  address: 'Address local variables as {prefix} and machine I/O by its assigned name.',
  stop: 'Stop the simulation to change the PLC.', settings: 'Settings for {name}',
})

interface Props {
  store: EditorStore
  state: EditorState
  active: string | null
  viewOnly: boolean
  controller: EditorController | null
  program: ProgramStore
  settings: Ref<() => void>
}

export function PlcSelector({ store, state, active, viewOnly, controller, program, settings }: Props) {
  const d = state.controller?.devices?.find(p => p.name === active)
  const [action, setAction] = useState<'create' | 'settings' | 'remove' | 'links' | null>(null)
  const [busy, setBusy] = useState(false)
  const [name, setName] = useState('')
  const [error, setError] = useState('')
  const locked = viewOnly || state.readOnly || state.running || !!state.stDialect || !!state.plcModule ||
    !!state.plcModuleHeld || !!state.packageEdit || state.externalPlc.enabled
  const open = (next: typeof action) => {
    setName(next === 'create' ? '' : active ?? '')
    setAction(next)
    setError('')
  }
  useImperativeHandle(settings, () => () => open('settings'))
  const edit = (fn: () => void) => {
    try { fn(); open(null) }
    catch (e) { setError(e instanceof Error ? e.message : String(e)) }
  }
  const download = async (target: 'iec-text' | 'plcopen-xml') => {
    try {
      const { exportStProgram } = await import('../../program/stFileTransfer')
      exportStProgram(program, target)
      open(null)
    } catch (e) { setError(e instanceof Error ? e.message : String(e)) }
  }
  const devices = state.controller?.devices ?? []
  const legacy = new Set(state.controller?.programs.flatMap(p => p.machinePlc && !devices.some(q => q.name === p.machinePlc) ? [p.machinePlc] : []))
  const bindings = d?.programs.filter(p => p.binding) ?? []
  const own = new Set(bindings.map(p => p.binding))
  const wires = state.controller?.links?.filter(link => [link.from, link.to].some(tag =>
    own.has(tag.split('.')[0]) || tag.startsWith(active + '::'))) ?? []
  const save = () => edit(() => action === 'create' ? createPlc(store, name.trim()) :
    changePlcName(store, active!, action === 'remove' ? null : name.trim()))
  if (!devices.length && !legacy.size && locked) return null
  return <div className="plc-selector" onPointerDown={e => e.stopPropagation()} onKeyDown={e => {
    if (action && e.key === 'Escape') { e.stopPropagation(); open(null) }
  }}>
    <select aria-label={t(M.select)} value={active ?? ''} data-testid="plc-document-select"
      onChange={e => {
        const value = e.target.value
        if (value.startsWith('$')) edit(() => separatePlc(store, value.slice(1)))
        else { open(null); selectPlc(store, value || null) }
      }}>
      <option value="">{t(M.project)}</option>
      {devices.map(p => <option key={p.name} value={p.name}>{p.name}</option>)}
      {!locked && [...legacy].map(n => <option key={n} value={'$' + n}>{t(M.convert, { name: n })}</option>)}
    </select>
    {!locked && <button type="button" data-testid="plc-document-new" title={t(M.add)} aria-label={t(M.add)}
      onClick={() => open(action === 'create' ? null : 'create')}>＋</button>}
    {d && <button type="button" data-testid="plc-document-settings" title={t(M.properties)} aria-label={t(M.properties)}
      onClick={() => open(action ? null : 'settings')}>•••</button>}
    {(action || error) && <div className="plc-document-settings" role="dialog" data-testid="plc-document-dialog">
      <div className="plc-document-actions">
        <strong>{action === 'create' ? t(M.add) : t(M.settings, { name: active ?? '' })}</strong>
        <button type="button" aria-label={t(M.close)} onClick={() => open(null)}>×</button>
      </div>
      {action === 'remove' && <span>{t(M.discard, { name: active! })}</span>}
      {!locked && action && action !== 'links' && <form className="plc-document-actions" onSubmit={e => { e.preventDefault(); save() }}>
        {action !== 'remove' && <input autoFocus spellCheck={false} maxLength={32} value={name} placeholder={t(M.name)}
          data-testid="plc-document-name" aria-label={t(M.name)} onChange={e => setName(e.target.value)} />}
        <button type="submit" data-testid="plc-document-save" disabled={action !== 'remove' && (!name.trim() || name === active)}>
          {t(action === 'create' ? M.create : action === 'remove' ? M.remove : M.rename)}
        </button>
        {action !== 'settings' && <button type="button" onClick={() => open(null)}>{t(M.cancel)}</button>}
      </form>}
      {error && <span className="props-error" role="alert">{error}</span>}
      {d && action === 'links' && <Suspense fallback={null}>
        <Connections device={d.name} store={store} state={state} controller={controller} busy={busy} onClose={() => open(null)}
          run={async fn => {
            setError('')
            setBusy(true)
            try { await fn() }
            catch (e) { setError(e instanceof Error ? e.message : String(e)) }
            finally { setBusy(false) }
          }} />
      </Suspense>}
      {d && action === 'settings' && <>
        {state.running && <MachinePlcControl name={d.name} readOnly={viewOnly || state.readOnly} controller={controller} />}
        {state.running && <span>{t(M.stop)}</span>}
        <strong>{t(M.mappings)}</strong>
        {bindings.length === 0 && <span>{t(M.unbound)}</span>}
        {bindings.map(p => <div className="plc-document-actions" key={p.name}>
          <code>{t(M.local, { program: p.name, task: p.task ?? '' })}</code>
          <button type="button" onClick={() => {
            const root = state.controller?.programs.find(q => q.name === p.binding)?.machineRoot
            if (root) store.select(root)
            open(null)
          }}>{p.binding}</button>
        </div>)}
        <span>{t(M.address, { prefix: d.name + '::' })}</span>
        {!locked && <button type="button" data-testid="plc-document-links" onClick={() => open('links')}>{t(M.inputs)}</button>}
        {locked && (wires.length > 0 || !!d.links?.length) && <strong>{t(M.inputs)}</strong>}
        {[...wires, ...d.links ?? []].map((link, i) => <code key={i}>{link.from} → {link.to}</code>)}
        <div className="plc-document-actions">
          {!locked && <button type="button" onClick={() => { open(null); runCommand('file.importPlc') }}>{getCommand('file.importPlc')?.label}</button>}
          <button type="button" onClick={() => void download('iec-text')}>{t(M.export)}</button>
          <button type="button" onClick={() => void download('plcopen-xml')}>{t(M.xml)}</button>
          {!locked && <button type="button" disabled={!!bindings.length} data-testid="plc-document-remove" onClick={() => open('remove')}>{t(M.remove)}</button>}
        </div>
      </>}
    </div>}
  </div>
}
