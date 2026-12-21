import type { ReactElement, ReactNode } from 'react'
import { defineMessages, t } from '../../../core/i18n'

const M = defineMessages('diagramForm', {
  cancel: 'Cancel',
  save: 'Save',
  remove: 'Delete',
})

export function DiagramForm({ title, children, problem, submit, cancel, remove }: {
  title: string
  children: ReactNode
  problem?: string | null
  submit: () => void
  cancel: () => void
  remove?: () => void
}): ReactElement {
  return (
    <form className="diagram-form" onSubmit={(e) => { e.preventDefault(); submit() }} onKeyDown={(e) => {
      e.stopPropagation()
      if (e.key === 'Escape') cancel()
    }}>
      <header>
        <strong>{title}</strong>
        {remove && <button className="ld-btn" type="button" data-testid="diagram-delete" onClick={remove}>{t(M.remove)}</button>}
        <button className="ld-btn" type="button" onClick={cancel}>{t(M.cancel)}</button>
        <button className="ld-btn primary" data-testid="diagram-save" type="submit" disabled={!!problem}>{t(M.save)}</button>
      </header>
      {problem && <div role="alert">{problem}</div>}
      <div className="diagram-fields">{children}</div>
    </form>
  )
}
