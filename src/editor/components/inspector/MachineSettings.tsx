import { useState } from 'react'
import { defineMessages, t } from '../../../core/i18n'
import type { MachineParameter, MachineParameterValue } from '../../../core/scene/machineParameters'
import { runCommand } from '../../commands'
import { configureMachine } from '../../program/machineParameters'
import { attachedProgram } from '../../program/machines'
import type { EditorState, EditorStore } from '../../store/store'
import { MachineParameterField } from '../MachineParameterField'
import '../../styles/machine-settings.css'

const M = defineMessages('machineInspector', {
  title: 'Machine settings',
  edit: 'Edit parameters',
  add: 'Expose a parameter',
  configure: 'Apply',
  cancel: 'Cancel',
  reset: 'Reset to defaults',
  stopped: 'Stop the simulation to change settings.',
  moved: 'Changing the layout keeps connected machines aligned.',
  restore: 'Restore {name} to {value}',
  yes: 'On',
  no: 'Off',
})

export default function MachineSettings({ store, state, root }: { store: EditorStore; state: EditorState; root: string }) {
  const program = attachedProgram(state, root)
  if (!program) return null
  const settings = program.parameters ?? []
  const locked = state.readOnly || state.running || !!state.stDialect || !!state.plcModule || !!state.plcModuleHeld || state.externalPlc.enabled
  const connected = state.controller?.connections?.some(c => c.physical && (c.a.root === root || c.b.root === root))
  if (!settings.length && locked) return null
  return <section className="machine-settings" data-testid="machine-settings">
    <div className="machine-settings-head">
      <strong>{t(M.title)}</strong>
      {!locked && <button type="button" data-testid="machine-settings-edit" onClick={() => runCommand('edit.machine')}>
        {t(settings.length ? M.edit : M.add)}
      </button>}
    </div>
    {!!settings.length && <Values key={JSON.stringify([root, locked, settings])} store={store} root={root} settings={settings}
      locked={locked} connected={!!connected} />}
    {state.running && <small>{t(M.stopped)}</small>}
  </section>
}

function Values({ store, root, settings, locked, connected }: {
  store: EditorStore; root: string; settings: MachineParameter[]; locked: boolean; connected: boolean
}) {
  const [pending, setPending] = useState<Record<string, MachineParameterValue>>({})
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const valueOf = (p: MachineParameter) => Object.hasOwn(pending, p.name) ? pending[p.name]! : p.value
  const dirty = settings.filter(p => valueOf(p) !== p.value)
  const change = (values: typeof pending) => { setPending(values); setError('') }
  const geometry = connected && dirty.some(p => p.targets.some(t => t.kind === 'position' || t.kind === 'port'))
  return <form onSubmit={async e => {
    e.preventDefault()
    if (locked || saving || !dirty.length) return
    setSaving(true)
    try {
      await configureMachine(store, root, pending)
      change({})
    } catch (err) { setError(err instanceof Error ? err.message : String(err)) }
    finally { setSaving(false) }
  }}>
    {settings.map(p => {
      const value = valueOf(p)
      const restore = t(M.restore, { name: p.name, value: typeof p.default === 'boolean' ? t(p.default ? M.yes : M.no) : String(p.default) })
      return <div className="machine-setting" key={p.name} data-testid="machine-setting" data-name={p.name}>
        <label><span title={p.name}>{p.name}</span>
          <MachineParameterField parameter={p} value={value} disabled={locked || saving} testId="machine-setting-value"
            onChange={v => change({ ...pending, [p.name]: v })} />
        </label>
        <button type="button" aria-label={restore} title={restore} disabled={locked || saving || value === p.default}
          onClick={() => change({ ...pending, [p.name]: p.default })}>↶</button>
      </div>
    })}
    {geometry && <small>{t(M.moved)}</small>}
    {error && <span className="props-error" role="alert">{error}</span>}
    {!locked && <div className="machine-settings-actions">
      <button type="button" data-testid="machine-settings-reset" disabled={saving || !settings.some(p => valueOf(p) !== p.default)}
        onClick={() => change(Object.fromEntries(settings.map(p => [p.name, p.default])))}>{t(M.reset)}</button>
      {!!dirty.length && <button type="button" disabled={saving} onClick={() => change({})}>{t(M.cancel)}</button>}
      <button type="submit" className="props-ok" data-testid="machine-settings-apply" disabled={saving || !dirty.length}>{t(M.configure)}</button>
    </div>}
  </form>
}
