import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { defineMessages, t } from '../../../core/i18n'
import { resolveKeyAction } from '../../../core/keymap'
import { readDiagrams } from '../../../plc/diagrams'
import { listTags, type TagRow } from '../../../plc/tags'
import type { Diagnostic, TagValue } from '../../../plc/types'
import { watchScopes } from '../../../plc/watchScope'
import { checkFor } from '../../program/programWorkerClient'
import { FoldIcon } from '../toolbarIcons'
import { LadderVariables } from './LadderVariables'
import { renameDeclaration, type PlcPanelCtx } from './plcPanelParts'
import { useLadderWatch } from './useLadderWatch'
import { FbdView } from './FbdView'
import { SfcView } from './SfcView'
import '../../styles/plc-diagrams.css'

const M = defineMessages('diagramView', {
  variables: 'Variables',
  source: 'Show as text',
  main: 'Top-level code',
  missing: 'Open the text to correct the diagram.',
  idle: 'No task runs this program.',
  stale: 'Live values are hidden until the running program matches the diagram.',
  snapshot: 'Values at the end of the latest scan',
  instance: 'Monitored instance',
  live: 'Live',
  invalid: 'Check the syntax or open the source to edit the diagram.',
})

export interface DiagramProps {
  source: string
  rows: readonly TagRow[]
  readOnly: boolean
  read: (operand: string) => TagValue | undefined
  edit: (next: string) => boolean
}

export function DiagramView({ ctx }: { ctx: PlcPanelCtx }): ReactElement {
  const { diagramSource: source, readOnly, activeBlock, face, monitored, showText, state } = ctx
  const block = ctx.blocks[activeBlock]
  const pou = block?.name ?? ''
  const [variables, setVariables] = useState(false)
  const [chosen, choose] = useState('')
  const [failure, setFailure] = useState<string | null>(null)
  const root = useRef<HTMLDivElement>(null)
  const diagrams = readDiagrams(source)
  const chart = face === 'sfc' ? diagrams.sfc.find((s) => s.pou === pou) : null
  const diagram = face === 'fbd' ? diagrams.fbd.find((s) => s.pou === pou) : null
  const section = chart ?? diagram
  const rows = useMemo(() => listTags(source).filter((row) => row.scope.kind === 'controller' ? !pou : row.scope.name === pou), [source, pou])
  const [checked, setChecked] = useState<{ source: string; items: readonly Diagnostic[] } | null>(null)
  const { controller, stScanMs: scanMs, externalPlc: { mainName: defaultName } } = state
  useEffect(() => {
    let current = true
    void checkFor({ source, controller, scanMs, defaultName }).then(
      (d) => { if (current) setChecked({ source, items: d.source }) },
      () => undefined,
    )
    return () => { current = false }
  }, [source, controller, scanMs, defaultName])
  const diagnostics = checked?.source === source ? checked.items : []
  const instances = ctx.table.shown.programs
  const scopes = useMemo(() => watchScopes(source, instances, monitored), [source, instances, monitored])
  const shared = scopes.shared.find((s) => s.type === pou)
  const idle = block?.kind === 'programPou' && !instances.some((p) => p.type?.toUpperCase() === pou.toUpperCase())
  // A block type may run several times with separate step memory. Offer the instances the watch
  // image can address directly by declaration, including those in different tasks.
  const blockInstances = useMemo(() => {
    if (block?.kind !== 'functionBlock') return []
    return listTags(source).flatMap(({ type, name, scope }) => {
      if (type.toUpperCase() !== pou.toUpperCase()) return []
      if (scope.kind === 'controller') return [name]
      return instances.filter((p) => p.type?.toUpperCase() === scope.name.toUpperCase()).map((p) => `${p.name}.${name}`)
    })
  }, [block?.kind, source, pou, instances])
  const selected = blockInstances.includes(chosen) ? chosen : blockInstances[0]
  const stale = ctx.live && !!(ctx.controller?.programOutOfDate || ctx.controller?.programAttachFailure || state.plcModule || state.plcModuleHeld)
  const live = ctx.live && !idle && !stale && block?.kind !== 'function' && (block?.kind !== 'functionBlock' || !!selected)
  const { valueOf } = useLadderWatch(live, ctx.watch, source, undefined, undefined, undefined)
  const read = (name: string): TagValue | undefined => {
    if (!live || !section) return
    const key = scopes.keyAt(section.start, name)
    return key === null ? selected ? valueOf(`${selected}.${name}`) : undefined : valueOf(key)
  }
  const edit = (next: string): boolean => {
    if (readOnly || ctx.currentSource() !== source) return false
    const result = readDiagrams(next)
    // A stored task table lives outside the text, so the source-only parse can flag the
    // top-level statements alongside a PROGRAM. Keep existing notes out of the edit gate.
    const existing = readDiagrams(source).notes.map((n) => n.message)
    const added = result.notes.find((n) => {
      const i = existing.indexOf(n.message)
      if (i < 0) return true
      existing.splice(i, 1)
      return false
    })
    if (added || !result.ok || !result[face === 'sfc' ? 'sfc' : 'fbd'].some((s) => s.pou === pou)) {
      setFailure(added?.message ?? t(M.invalid))
      return false
    }
    setFailure(null)
    if (source !== next) ctx.applyDiagramEdit(next)
    root.current?.focus({ preventScroll: true })
    return true
  }
  const props = { source, rows, readOnly, edit, read }
  return (
    <div className="ld-root diagram-root" ref={root} tabIndex={0} data-testid={`${face}-view`} onKeyDown={(e) => {
      if (readOnly || (e.target as HTMLElement).matches('input, textarea, select')) return
      const action = resolveKeyAction(e, 'editor')
      if (action !== 'edit.undo' && action !== 'edit.redo') return
      e.stopPropagation()
      e.preventDefault()
      if (action === 'edit.undo') ctx.undo()
      else ctx.redo()
    }}>
      <header className="diagram-bar">
        <b>{face.toUpperCase()}</b>
        <strong>{pou || t(M.main)}</strong>
        {live && <span className="diagram-live" title={t(M.snapshot)}>{t(M.live)} {shared?.monitored}</span>}
        {live && selected && <select value={selected} aria-label={t(M.instance)} onChange={(e) => choose(e.target.value)}>
          {blockInstances.map((name) => <option key={name}>{name}</option>)}
        </select>}
        <button className="ld-btn" type="button" data-testid="diagram-vars" aria-expanded={variables} onClick={() => setVariables(!variables)}>
          <FoldIcon closed={!variables} /> {t(M.variables)} {rows.length}
        </button>
        <button className="ld-btn" type="button" data-testid="diagram-show-text" onClick={() => showText(section?.start ?? 0)}>{t(M.source)}</button>
      </header>
      {idle ? <div className="ld-idle">{t(M.idle)}</div> : stale && <div className="ld-idle">{t(M.stale)}</div>}
      {diagnostics.length > 0 && <div className="diagram-diagnostics">{diagnostics.map((d, i) => (
        <button type="button" key={i} className={d.severity === 'warning' ? 'warn' : ''} onClick={() => showText(d.pos.offset)}>
          {d.pos.line} · {d.message}
        </button>
      ))}</div>}
      {failure && <button type="button" className="ld-toast" onClick={() => setFailure(null)}>{failure} ×</button>}
      {variables && <div className="diagram-vars">
        <LadderVariables source={source} pou={pou} kind={!pou ? 'top' : block?.kind === 'programPou' ? 'program' : 'block'}
          rows={rows} readOnly={readOnly} onEdit={edit} onShowText={showText}
          onRenameTag={readOnly ? undefined : (scope, from, to) => renameDeclaration(ctx, scope, from, to)} />
      </div>}
      {chart ? <SfcView {...props} chart={chart} /> :
        diagram ? <FbdView {...props} diagram={diagram} /> :
          <div className="ld-idle">{t(M.missing)}</div>}
    </div>
  )
}
