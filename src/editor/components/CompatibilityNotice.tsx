import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { defineMessages, t } from '../../core/i18n'
import type { SimClient } from '../../sim/client'
import { javaScriptParts, jsPartsEnd, markNoticeSeen, migrationGuideLabel, noticeSeen, openAffectedParts, openMigrationGuide } from '../partMigration'
import type { EditorStore } from '../store/store'
import { CloseIcon } from './toolbarIcons'

const M = defineMessages('compatibilityNotice', {
  title: 'JavaScript compatibility mode',
  used: {
    one: '{count} placed part uses JavaScript.',
    other: '{count} placed parts use JavaScript.',
  },
  hint: 'Support for JavaScript parts ends on {date}. Convert these parts to OIP Script before then. They may also slow the simulation.',
  parts: 'View affected parts',
  dismiss: 'Dismiss',
})

export function CompatibilityNotice({ sim, store, project }: { sim: SimClient; store: EditorStore; project: string }) {
  const subscribe = useCallback((notify: () => void) => {
    sim.onRuntimeChange = notify
    return () => { sim.onRuntimeChange = () => {} }
  }, [sim])
  const runtime = useSyncExternalStore(subscribe, () => sim.stepStats?.runtime?.kind)
  return runtime === 'compatibility' ? <PartNotice key={project} store={store} project={project} /> : null
}

function PartNotice({ store, project }: { store: EditorStore; project: string }) {
  // Read the document once on entry to compatibility mode, including a live handoff.
  const [count, setCount] = useState(() => {
    if (noticeSeen(project)) return 0
    let n = 0
    for (const group of javaScriptParts(store.documentScene().parts).values()) n += group.ids.length
    return n
  })
  useEffect(() => {
    if (count) markNoticeSeen(project)
  }, [project, count])
  if (!count) return null
  return (
    <div className="part-build-toasts">
      <div className="part-build-toast info" role="status" data-testid="compatibility-notice">
        <div className="part-build-toast-body">
          <span className="part-build-toast-title">{t(M.title)}</span>
          <span className="part-build-toast-error">{t(M.used, { count })} {t(M.hint, { date: jsPartsEnd() })}</span>
          <div className="compatibility-actions">
            <button className="part-build-toast-action" onClick={openAffectedParts}>{t(M.parts)}</button>
            <button className="part-build-toast-action" onClick={openMigrationGuide}>{migrationGuideLabel()}</button>
          </div>
        </div>
        <button className="part-build-toast-close" title={t(M.dismiss)} aria-label={t(M.dismiss)} onClick={() => setCount(0)}>
          <CloseIcon />
        </button>
      </div>
    </div>
  )
}
