import { useMemo, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { defineMessages, t } from '../../core/i18n'
import type { AddKind } from '../project/addToProject'
import { keepTest, keepTutorial, readTestText, readTutorialText, starterTutorial, testPrompt, tutorialPrompt, type Read } from '../project/addToProjectText'
import type { EditorStore } from '../store/store'
import { activeClipboard, dialogHost } from '../dialogHost'
import { trapTab, useModalKeys } from './inspector/menu'
import { CloseIcon } from './toolbarIcons'

const M = defineMessages('addToProject', {
  tutorialTitle: 'New Tutorial',
  testTitle: 'New Project Test',
  close: 'Close',
  tutorialIntro: 'A tutorial walks a person through a task in this project, one step at a time. It is kept in the project and travels with it.',
  testIntro: 'A test states what a working line does. It is kept in the project, and Run Project Tests says whether the line still passes.',
  starterHead: 'Start from an example',
  starterText: 'Four steps that show how a step points at something and what moves it on. Change them in the project folder, or have an assistant rewrite them.',
  starterName: 'Title',
  starterDefault: 'My tutorial',
  create: 'Create',
  badTitle: 'Give it a title of up to 120 characters.',
  writtenHead: 'Have an assistant write it',
  stepCopy: 'Press Copy prompt.',
  stepAskTutorial: 'Paste it into an AI assistant, and write in what the tutorial should teach.',
  stepAskTest: 'Paste it into an AI assistant, and write in what the test should prove.',
  stepPaste: "Paste the assistant's reply in the box below. It is checked before anything is added.",
  copy: 'Copy prompt',
  copied: 'Copied',
  copyFailed: 'The prompt could not be copied here.',
  paste: 'Paste the reply here, or drop a .json file',
  pasteLabel: 'The tutorial or test as JSON',
  readyTutorial: { one: 'Ready: "{title}", {count} step.', other: 'Ready: "{title}", {count} steps.' },
  readyTest: { one: 'Ready: "{title}", {count} check.', other: 'Ready: "{title}", {count} checks.' },
  cancel: 'Cancel',
  add: 'Add to Project',
  testAddedTitle: 'Test added',
  testAdded: 'Run Project Tests runs "{name}" with the others.',
})

/**
 * Add a tutorial or a test to the project: the two things a project holds that are written as text and have no
 * editor in the app. Either can be written by an AI assistant from a prompt this copies, and its answer pasted here,
 * where it is checked as the agent tools check one. A tutorial can also start from an example, where the project has
 * a folder: the example is changed as a file, so without a folder it could be run and never made one's own.
 */
export function AddToProjectDialog({ store, kind, onClose }: { store: EditorStore; kind: AddKind; onClose: () => void }): ReactElement {
  const tutorial = kind === 'tutorial'
  const [starter] = useState(() => {
    const s = store.getState()
    return tutorial && (s.linkedFolder !== null || s.folderPath !== null)
  })
  const [host] = useState(dialogHost)
  const dialogRef = useRef<HTMLDivElement>(null)
  const [title, setTitle] = useState(() => t(M.starterDefault))
  const [text, setText] = useState('')
  const [copied, setCopied] = useState<'no' | 'yes' | 'failed'>('no')
  const [refused, setRefused] = useState<string | null>(null)
  useModalKeys(onClose, (e) => {
    if (dialogRef.current) trapTab(dialogRef.current, e)
  })

  const read = useMemo<Read<{ title: string; count: number; keep: () => string | null }> | null>(() => {
    if (text.trim() === '') return null
    if (tutorial) {
      const r = readTutorialText(store, text)
      return r.ok ? { ok: true, warnings: r.warnings, value: { title: r.value.title, count: r.value.steps.length, keep: () => keepTutorial(store, r.value) } } : r
    }
    const r = readTestText(store, text)
    return r.ok ? { ok: true, warnings: r.warnings, value: { title: r.value.name ?? '', count: r.value.checks.length, keep: () => keepTest(store, r.value) } } : r
  }, [store, text, tutorial])

  const finish = (error: string | null, added?: string): void => {
    if (error !== null) {
      setRefused(error)
      return
    }
    if (added !== undefined) store.showSaveNotice(t(M.testAddedTitle), t(M.testAdded, { name: added }))
    onClose()
  }
  const createStarter = (): void => {
    const starter = starterTutorial(store, title)
    if (starter === null) setRefused(t(M.badTitle))
    else finish(keepTutorial(store, starter))
  }
  const addRead = (): void => {
    if (read?.ok) finish(read.value.keep(), tutorial ? undefined : read.value.title)
  }
  const copyPrompt = (): void => {
    const prompt = tutorial ? tutorialPrompt(store) : testPrompt(store)
    const clipboard = activeClipboard()
    if (!clipboard) {
      setCopied('failed')
      return
    }
    clipboard.writeText(prompt).then(
      () => setCopied('yes'),
      () => setCopied('failed'),
    )
  }
  const dropFile = (file: File | undefined): void => {
    if (!file) return
    file.text().then(
      (dropped) => {
        setRefused(null)
        setText(dropped)
      },
      () => undefined,
    )
  }

  return createPortal(
    <div className="author-backdrop" onPointerDown={onClose}>
      <div
        ref={dialogRef}
        className="author-dialog add-project"
        role="dialog"
        aria-label={t(tutorial ? M.tutorialTitle : M.testTitle)}
        data-testid="add-to-project"
        data-kind={kind}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <div className="author-head">
          <h2>{t(tutorial ? M.tutorialTitle : M.testTitle)}</h2>
          <button className="author-close" title={t(M.close)} aria-label={t(M.close)} onClick={onClose}>
            <CloseIcon />
          </button>
        </div>
        <p className="author-intro">{t(tutorial ? M.tutorialIntro : M.testIntro)}</p>

        {starter && (
          <section className="add-project-part">
            <h3>{t(M.starterHead)}</h3>
            <p>{t(M.starterText)}</p>
            <div className="add-project-row">
              <input
                type="text"
                aria-label={t(M.starterName)}
                data-testid="add-tutorial-title"
                value={title}
                maxLength={120}
                autoFocus
                onChange={(e) => {
                  setRefused(null)
                  setTitle(e.target.value)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') createStarter()
                }}
              />
              <button data-testid="add-tutorial-starter" disabled={title.trim() === ''} onClick={createStarter}>
                {t(M.create)}
              </button>
            </div>
          </section>
        )}

        <section className="add-project-part">
          <h3>{t(M.writtenHead)}</h3>
          <ol className="add-project-steps">
            <li>{t(M.stepCopy)}</li>
            <li>{t(tutorial ? M.stepAskTutorial : M.stepAskTest)}</li>
            <li>{t(M.stepPaste)}</li>
          </ol>
          <div className="add-project-row">
            <button data-testid="add-copy-prompt" onClick={copyPrompt}>
              {t(copied === 'yes' ? M.copied : M.copy)}
            </button>
            {copied === 'failed' && <span className="add-project-error">{t(M.copyFailed)}</span>}
          </div>
          <textarea
            className="add-project-text"
            data-testid="add-paste"
            aria-label={t(M.pasteLabel)}
            placeholder={t(M.paste)}
            spellCheck={false}
            value={text}
            autoFocus={!starter}
            onChange={(e) => {
              setRefused(null)
              setText(e.target.value)
            }}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault()
              dropFile(e.dataTransfer.files[0])
            }}
          />
          {read?.ok === false && (
            <ul className="add-project-list add-project-error" data-testid="add-errors">
              {read.errors.map((line, i) => (
                <li key={i}>{line}</li>
              ))}
            </ul>
          )}
          {read?.ok && (
            <>
              <p className="add-project-ready" data-testid="add-ready">
                {t(tutorial ? M.readyTutorial : M.readyTest, { title: read.value.title, count: read.value.count })}
              </p>
              {read.warnings.length > 0 && (
                <ul className="add-project-list add-project-warn" data-testid="add-warnings">
                  {read.warnings.map((line, i) => (
                    <li key={i}>{line}</li>
                  ))}
                </ul>
              )}
            </>
          )}
        </section>

        {refused !== null && (
          <p className="add-project-error" data-testid="add-refused">
            {refused}
          </p>
        )}
        <div className="add-project-actions">
          <button onClick={onClose}>{t(M.cancel)}</button>
          <button data-testid="add-confirm" disabled={!read?.ok} onClick={addRead}>
            {t(M.add)}
          </button>
        </div>
      </div>
    </div>,
    host,
  )
}
