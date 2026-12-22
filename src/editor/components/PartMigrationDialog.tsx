import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { defineMessages, t } from '../../core/i18n'
import { dialogHost } from '../dialogHost'
import { closeMigration, javaScriptParts, jsPartsEnd, migrationGuideLabel, openMigrationGuide } from '../partMigration'
import type { EditorStore } from '../store/store'
import { trapTab, useModalKeys } from './inspector/menu'
import { CloseIcon } from './toolbarIcons'

const M = defineMessages('partMigrationDialog', {
  title: 'Move to OIP Script',
  intro: 'Support for JavaScript parts ends on {date}. Until then they run in compatibility mode. Convert them to OIP Script by hand or with an AI assistant.',
  backup: 'Save a backup and record how the part responds to its inputs.',
  replace: 'In Parts, open Edit Behavior. Replace the JavaScript with OIP Script and choose Apply. Keep the same parameters and tag names.',
  verify: 'Stop and restart the simulation. Check every placement before converting another part.',
  parts: 'Affected parts',
  select: 'Select all placements of {name}',
  close: 'Close',
})

export default function PartMigrationDialog({ page, store }: { page: 'guide' | 'parts'; store: EditorStore }) {
  const [host] = useState(dialogHost)
  const ref = useRef<HTMLDivElement>(null)
  const [groups] = useState(() => page === 'parts' ? javaScriptParts(store.documentScene().parts) : null)
  const guide = page === 'guide' || !groups?.size
  const title = t(guide ? M.title : M.parts)
  useModalKeys(closeMigration, e => {
    if (ref.current) trapTab(ref.current, e)
  })
  useEffect(() => {
    const prior = host.ownerDocument.activeElement as HTMLElement | null
    ref.current?.focus()
    return () => prior?.focus()
  }, [host, page])
  return createPortal(
    <div className="author-backdrop migration-backdrop" onPointerDown={closeMigration}>
      <div ref={ref} className="author-dialog migration-dialog" tabIndex={-1} role="dialog" aria-modal="true"
        aria-label={title} data-testid="part-migration" onPointerDown={e => e.stopPropagation()}>
        <div className="author-head">
          <h2>{title}</h2>
          <button className="author-close" aria-label={t(M.close)} title={t(M.close)} onClick={closeMigration}>
            <CloseIcon />
          </button>
        </div>
        {guide ? (
          <>
            <p className="author-intro">{t(M.intro, { date: jsPartsEnd() })}</p>
            <ol>
              <li>{t(M.backup)}</li>
              <li>{t(M.replace)}</li>
              <li>{t(M.verify)}</li>
            </ol>
          </>
        ) : (
          <>
            <div className="migration-parts">
              {Array.from(groups, ([id, { name, ids }]) => (
                <button key={id} title={t(M.select, { name })} onClick={() => {
                  store.selectMany(ids)
                  closeMigration()
                }}>
                  <span>{name}<small>{id}</small></span>
                  <strong>× {ids.length}</strong>
                </button>
              ))}
            </div>
            <button className="part-build-toast-action" onClick={openMigrationGuide}>{migrationGuideLabel()}</button>
          </>
        )}
      </div>
    </div>,
    host,
  )
}
