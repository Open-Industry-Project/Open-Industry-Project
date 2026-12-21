// In-browser behavior-script editor for custom parts - the web peer of the desktop "eject to VS Code" loop.
//
// A part = geometry (rig links/joints, edited in the Inspector) + a behavior script run every sim tick. On
// the desktop the script ejects to a watched folder and opens in VS Code; this is the browser's way to author
// it (docs/architecture.md). It is a CodeMirror editor with the ST editor's look (program/stLang.ts). Its only
// problems are validatePart()'s, the same check every Apply, the disk import and the CLIs run, so the editor, an
// agent and a CLI always report the same problems.
//
// Lazy-loaded (behaviorEditorChunk.ts) so the JavaScript language stays out of the main editor bundle.

import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { bracketMatching, indentOnInput, syntaxHighlighting } from '@codemirror/language'
import { setDiagnostics, type Diagnostic } from '@codemirror/lint'
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search'
import { Compartment, EditorState, type Text } from '@codemirror/state'
import { drawSelection, EditorView, highlightActiveLine, keymap, lineNumbers } from '@codemirror/view'
import { isOipScript } from '../../core/parts/oipSource'
import { getPackage } from '../../core/parts/partRegistry'
import { migrationGuideLabel, migrationGuideOpen, openMigrationGuide } from '../partMigration'
import { behaviorLanguage } from '../program/behaviorLang'
import { peersEditingPart, setLocalEditingPart, subscribePeers, type RemotePeer } from '../../collab/session'
import type { PartDiagnostic } from '../../sim/validatePart'
import type { EditorController } from '../controller'
import { stHighlight, stPhrases, stTheme } from '../program/stLang'
import { stSearchPanel } from '../program/stSearchPanel'
import { CloseIcon } from './toolbarIcons'
import { defineMessages, t } from '../../core/i18n'

const M = defineMessages('behaviorEditor', {
  applied: 'Behavior applied.',
  problemsToFix: {
    one: '{count} problem to fix before this applies.',
    other: '{count} problems to fix before this applies.',
  },
  confirmClose: 'Close without applying? Your changes to this behavior will be lost.',
  dialogLabel: 'Edit behavior',
  title: 'Behavior:',
  legacyJs: 'This part uses the frozen JavaScript SDK. Existing JavaScript parts still run, and no new JavaScript APIs will be added. Rewrite it in OIP Script when ready.',
  close: 'Close',
  othersEditingReadOnly: {
    one: '{names} is editing this part (opened read-only).',
    other: '{names} are editing this part (opened read-only).',
  },
  takeOver: 'Take over',
  othersEditing: {
    one: '{names} also has this part open. Your changes may overwrite theirs.',
    other: '{names} also have this part open. Your changes may overwrite theirs.',
  },
  noProblems: 'No problems. The script is valid.',
  lineN: 'line {line}',
  goToLine: 'Go to line {line}',
  apply: 'Apply',
})

/** A located problem as a CodeMirror diagnostic: one character at its line and column, clamped to the text. */
function cmDiagnostic(doc: Text, d: PartDiagnostic): Diagnostic[] {
  if (d.line === undefined) return []
  const line = doc.line(Math.min(Math.max(d.line, 1), doc.lines))
  const from = line.from + Math.min(Math.max((d.column ?? 1) - 1, 0), line.length)
  return [{ from, to: Math.min(from + 1, line.to), severity: 'error', message: `[${d.code ?? d.kind}] ${d.message}` }]
}

function behaviorExtensions(readOnly: Compartment, isReadOnly: boolean, onChange: () => void, source: string) {
  return [
    lineNumbers(),
    highlightActiveLine(),
    drawSelection(),
    history(),
    indentOnInput(),
    bracketMatching(),
    closeBrackets(),
    search({ top: true, createPanel: stSearchPanel }),
    highlightSelectionMatches(),
    EditorState.allowMultipleSelections.of(true),
    // searchKeymap first: it binds Mod-f, which the browser would otherwise take for its own find
    keymap.of([...searchKeymap, ...closeBracketsKeymap, ...defaultKeymap, ...historyKeymap, ...completionKeymap, indentWithTab]),
    behaviorLanguage(source),
    syntaxHighlighting(stHighlight),
    autocompletion(),
    readOnly.of(EditorState.readOnly.of(isReadOnly)),
    EditorView.updateListener.of((u) => {
      if (u.docChanged) onChange()
    }),
    stTheme,
    stPhrases(),
  ]
}

interface Props {
  packageId: string
  controller: EditorController | null
  onClose: () => void
}


/**
 * Modal code editor for a custom part's behavior script. Live-validates while typing (squiggles + a problem
 * list, validate-only - no commit) and applies the script to the live package on Apply, which is what keeps it:
 * the edit lands in the project's parts, stored with the project. Closing with unapplied changes asks first.
 * Default-exported for React.lazy.
 */
export default function BehaviorEditor({ packageId, controller, onClose }: Props) {
  const hostRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const readOnlyConf = useRef(new Compartment()).current
  // the script as last applied (or as opened): closing with anything else in the editor asks first
  const appliedRef = useRef('')
  const [diags, setDiags] = useState<PartDiagnostic[]>([])
  const [status, setStatus] = useState<string | null>(null)
  // Soft lock: who else has this part open. If a peer already holds it we open read-only and offer
  // "Take over"; otherwise we claim it over awareness. Last-write-wins on a behavior script means
  // concurrent saves silently clobber, so this turns that into a visible, opt-in choice rather than
  // an enforced mutex (a hard lock can't be arbitrated on this CRDT transport and would strand a
  // crashed holder's lock). See store.commitPackage / schema.writePackage.
  const [othersEditing, setOthersEditing] = useState<RemotePeer[]>(() => peersEditingPart(packageId))
  const [readOnly, setReadOnly] = useState<boolean>(() => peersEditingPart(packageId).length > 0)
  const claimedRef = useRef(false)
  const pkg = getPackage(packageId)
  const pkgName = pkg?.name ?? packageId

  // Show validatePart's diagnostics as marks in the text and in the problem list.
  const showDiagnostics = (view: EditorView, d: PartDiagnostic[]): void => {
    setDiags(d)
    view.dispatch(setDiagnostics(view.state, d.flatMap((x) => cmDiagnostic(view.state.doc, x))))
  }

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    // Debounced live validate (validate-only; no package commit) so the marks track the script as you type.
    let timer: ReturnType<typeof setTimeout> | undefined
    const validate = async (view: EditorView): Promise<void> => {
      const draft = view.state.doc
      const problems = await controller?.validateBehavior(packageId, draft.toString()) ?? []
      if (viewRef.current === view && draft === view.state.doc) showDiagnostics(view, problems)
    }
    const validateSoon = (): void => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        const view = viewRef.current
        if (view) void validate(view)
      }, 500)
    }
    const doc = pkg?.behavior ?? ''
    const view = new EditorView({
      parent: host,
      state: EditorState.create({ doc, extensions: behaviorExtensions(readOnlyConf, readOnly, validateSoon, doc) }),
    })
    viewRef.current = view
    appliedRef.current = view.state.doc.toString()
    void validate(view)

    return () => {
      clearTimeout(timer)
      view.destroy()
      viewRef.current = null
    }
    // packageId is the identity of the part being edited; controller is stable for the session.
  }, [packageId, readOnlyConf])

  // Soft lock over awareness. Claim the part whenever nobody else holds it (on open, or when the
  // current holder leaves - presence is ephemeral, so a disconnect releases it), and release on close.
  useEffect(() => {
    const refresh = (): void => {
      const others = peersEditingPart(packageId)
      setOthersEditing(others)
      if (others.length === 0 && !claimedRef.current) {
        setLocalEditingPart(packageId)
        claimedRef.current = true
        setReadOnly(false)
      }
    }
    refresh()
    const unsub = subscribePeers(refresh)
    return () => {
      unsub()
      if (claimedRef.current) {
        setLocalEditingPart(null)
        claimedRef.current = false
      }
    }
  }, [packageId])

  // Keep the editor's editability in sync with the lock (e.g. after "Take over").
  useEffect(() => {
    viewRef.current?.dispatch({ effects: readOnlyConf.reconfigure(EditorState.readOnly.of(readOnly)) })
  }, [readOnly, readOnlyConf])

  // Grab the lock even though a peer holds it (soft, not enforced): both then see the warn banner.
  const takeOver = (): void => {
    setLocalEditingPart(packageId)
    claimedRef.current = true
    setReadOnly(false)
  }

  // Only a valid draft can replace the running behavior.
  const apply = async (): Promise<boolean> => {
    if (readOnly) return false
    const view = viewRef.current
    if (!view) return false
    const draft = view.state.doc
    const source = draft.toString()
    const current = () => viewRef.current === view && view.state.doc === draft && !view.state.readOnly
    const d = await controller?.editBehavior(packageId, source, current) ?? []
    if (!current()) return false
    showDiagnostics(view, d)
    if (d.length === 0) {
      appliedRef.current = source
      setStatus(t(M.applied))
      return true
    }
    setStatus(t(M.problemsToFix, { count: d.length }))
    return false
  }

  // A problem's line: put the cursor there, scroll it into view and hand the keyboard back to the editor.
  const goTo = (line: number, column = 1): void => {
    const view = viewRef.current
    if (!view) return
    const at = view.state.doc.line(Math.min(Math.max(line, 1), view.state.doc.lines))
    const pos = at.from + Math.min(Math.max(column - 1, 0), at.length)
    view.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: 'center' }) })
    view.focus()
  }

  // Close, but never silently drop an edit that hasn't been applied: the backdrop is one stray click away.
  const requestClose = (): void => {
    const current = viewRef.current?.state.doc.toString()
    if (!readOnly && current !== undefined && current !== appliedRef.current && !window.confirm(t(M.confirmClose))) return
    onClose()
  }
  const requestCloseRef = useRef(requestClose)
  useEffect(() => {
    requestCloseRef.current = requestClose
  })
  const dialogRef = useRef<HTMLDivElement>(null)

  // Escape closes the dialog. Inside it, the dialog's onKeyDown below hears the key after CodeMirror, which handles it
  // first when it has a use for it (the completion list, the find panel, several selections) and prevents its default. With focus
  // outside the dialog, this capture listener takes the key ahead of the editor controller, which would otherwise
  // read it as "clear the selection" behind the dialog.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || migrationGuideOpen() || dialogRef.current?.contains(e.target as Node)) return
      e.preventDefault()
      e.stopPropagation()
      if (!e.repeat) requestCloseRef.current()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])
  const onDialogKeyDown = (e: ReactKeyboardEvent): void => {
    if (e.key !== 'Escape' || e.defaultPrevented || migrationGuideOpen()) return
    e.preventDefault()
    e.stopPropagation()
    if (!e.repeat) requestClose()
  }

  return createPortal(
    <div className="behavior-backdrop" onClick={requestClose}>
      <div ref={dialogRef} className="behavior-dialog" role="dialog" aria-label={t(M.dialogLabel)} onClick={(e) => e.stopPropagation()} onKeyDown={onDialogKeyDown}>
        <div className="behavior-head">
          <h2>
            {t(M.title)} <span className="behavior-pkg">{pkgName}</span>
          </h2>
          <button className="behavior-close" title={t(M.close)} onClick={requestClose}>
            <CloseIcon />
          </button>
        </div>
        {pkg && !isOipScript(pkg.behavior) && (
          <div className="behavior-legacy">
            <span>{t(M.legacyJs)}</span>
            <button type="button" className="behavior-btn" onClick={openMigrationGuide}>
              {migrationGuideLabel()}
            </button>
          </div>
        )}
        {othersEditing.length > 0 && (
          <div className={`behavior-lock${readOnly ? '' : ' behavior-lock-warn'}`}>
            {readOnly ? (
              <>
                <span>
                  {t(M.othersEditingReadOnly, { count: othersEditing.length, names: othersEditing.map((p) => p.name).join(', ') })}
                </span>
                <button className="behavior-btn" onClick={takeOver}>
                  {t(M.takeOver)}
                </button>
              </>
            ) : (
              <span>
                ⚠ {t(M.othersEditing, { count: othersEditing.length, names: othersEditing.map((p) => p.name).join(', ') })}
              </span>
            )}
          </div>
        )}
        <div ref={hostRef} className="behavior-code" />
        <div className="behavior-problems">
          {diags.length === 0 ? (
            <span className="behavior-ok">{t(M.noProblems)}</span>
          ) : (
            diags.map((d, i) => {
              const body = (
                <>
                  {d.code ? <code>{d.code}</code> : <span className="behavior-problem-kind">{d.kind}</span>}
                  {d.line !== undefined ? <span className="behavior-problem-loc">{t(M.lineN, { line: d.line })}</span> : null}
                  <span className="behavior-problem-msg">{d.message}</span>
                </>
              )
              // a located problem is a link to its line, as a problems list is everywhere else
              return d.line !== undefined ? (
                <button key={i} type="button" className="behavior-problem behavior-problem-link" title={t(M.goToLine, { line: d.line })} onClick={() => goTo(d.line!, d.column)}>
                  {body}
                </button>
              ) : (
                <div key={i} className="behavior-problem">
                  {body}
                </div>
              )
            })
          )}
        </div>
        <div className="behavior-foot">
          <span className="behavior-status">{status}</span>
          <div className="behavior-actions">
            {/* Apply is all there is: the edit lands in the project's parts, which are stored with the project (on the
                desktop in its folder, by the folder sync) - nothing separate to save */}
            <button className="behavior-btn behavior-btn-primary" onClick={apply} disabled={!controller || readOnly}>
              {t(M.apply)}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  )
}
