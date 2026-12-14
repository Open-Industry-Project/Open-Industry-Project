import { useState } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { defineMessages, t } from '../../core/i18n'
import { commandEnabled, getCommand, runCommand } from '../commands'
import { withKeys } from '../keyHint'
import { tutorialTextRuns } from '../../core/project/projectTutorial'
import { pointAtPart, stopPointingAt } from '../tutorial/pointAt'
import { isCodeParagraph, listOf } from '../tutorial/stepText'
import { dialogHost } from '../dialogHost'
import { useModalKeys } from './inspector/menu'

const M = defineMessages('tutorialQuestion', {
  enlargePicture: 'Show the picture larger',
  largePicture: 'The picture, larger. Click anywhere to close it.',
  wrong: 'Not that one. Try again.',
  right: 'Right.',
  continue: 'Continue',
})

/**
 * A step's question: the choices as buttons. A wrong pick says so and can be tried again. The right one shows the
 * author's explanation and a Continue button, so the person reads it before the step moves on.
 */
export function TutorialQuestion({ question, onRight }: { question: { choices: readonly string[]; answer: number; explain?: string }; onRight: () => void }): ReactElement {
  const [picked, setPicked] = useState<number | null>(null)
  const right = picked === question.answer
  return (
    <div className="tut-question" data-testid="tutorial-question">
      {question.choices.map((choice, i) => (
        <button
          key={i}
          type="button"
          className={`tut-choice${picked === i ? (right ? ' right' : ' wrong') : ''}`}
          disabled={right}
          aria-pressed={picked === i}
          onClick={() => setPicked(i)}
        >
          {choice}
        </button>
      ))}
      {picked !== null && !right && <p className="tut-answer wrong">{t(M.wrong)}</p>}
      {right && (
        <>
          <p className="tut-answer right">{question.explain ?? t(M.right)}</p>
          <div className="lesson-foot">
            <button className="tut-btn tut-btn-primary" data-testid="tutorial-cta" onClick={onRight}>
              {t(M.continue)}
            </button>
          </div>
        </>
      )}
    </div>
  )
}

/** a step's picture at the size of the window, over the app: a click anywhere or Escape closes it */
function LargeImage({ src, onClose }: { src: string; onClose: () => void }): ReactElement {
  const [host] = useState(dialogHost)
  useModalKeys(onClose)
  return createPortal(
    <div className="tut-image-backdrop" role="dialog" aria-label={t(M.largePicture)} data-testid="tutorial-image-large" onPointerDown={onClose}>
      <img className="tut-image-large" src={src} alt="" />
    </div>,
    host,
  )
}

/**
 * A step's picture. It is drawn small, to leave the step's text in view in a narrow panel, so pressing it shows it
 * large: a screenshot of a panel is not read at the width of a card.
 */
function StepImage({ src }: { src: string }): ReactElement {
  const [large, setLarge] = useState(false)
  return (
    <>
      <button type="button" className="tut-image-open" data-testid="tutorial-image" title={t(M.enlargePicture)} aria-label={t(M.enlargePicture)} onClick={() => setLarge(true)}>
        <img className="tut-image" src={src} alt="" />
      </button>
      {large && <LargeImage src={src} onClose={() => setLarge(false)} />}
    </>
  )
}

/** The command a step offers, as a button the person presses: the one that does what the step waits for. */
export function TutorialOffer({ command }: { command: string }): ReactElement | null {
  const cmd = getCommand(command)
  if (!cmd) return null
  return (
    <button className="tut-btn tut-btn-primary" data-testid="tutorial-offer" disabled={!commandEnabled(command)} onClick={() => runCommand(command)}>
      {cmd.label}
    </button>
  )
}

/** a run of text, with each `**word**` marked as something the person types */
function typed(text: string, key: number): ReactNode[] {
  return text.split(/\*\*(.+?)\*\*/).map((seg, j) =>
    j % 2 === 1 ? (
      <span key={`${key}.${j}`} className="tut-kbd">
        {seg}
      </span>
    ) : (
      seg
    ),
  )
}

/**
 * a run of text, with each phrase that names a placed part as a button that shows which part it is: marked while the
 * pointer or the keyboard focus is on the phrase, and for a few seconds more, with the camera on it, when it is pressed
 */
function marked(text: string): ReactNode[] {
  return tutorialTextRuns(text).flatMap((run, i) => {
    if (typeof run === 'string') return typed(run, i)
    const point = (held: boolean) => (): void => pointAtPart({ name: run.name, node: run.node, label: run.text, held })
    return (
      <button
        key={i}
        type="button"
        className="tut-ref"
        data-testid="tutorial-part-ref"
        onPointerEnter={point(false)}
        onPointerLeave={stopPointingAt}
        onFocus={point(false)}
        onBlur={stopPointingAt}
        onClick={point(true)}
      >
        {run.text}
      </button>
    )
  })
}

function Paragraph({ para }: { para: string }): ReactElement {
  if (isCodeParagraph(para)) return <pre className="tut-code">{para}</pre>
  const list = listOf(para)
  if (list) {
    const items = list.items.map((item, j) => <li key={j}>{marked(item)}</li>)
    return list.start === null ? <ul className="tut-items">{items}</ul> : <ol className="tut-items" start={list.start}>{items}</ol>
  }
  return <p className="tut-body">{marked(para)}</p>
}

/**
 * A tutorial step's text, as the tour's card and the Lesson panel both show it, under its picture or clip. A picture
 * is pressed to show it large. A blank line starts a paragraph, a
 * paragraph whose every line is Structured Text shows as code, one whose every line is a list item shows as a list,
 * `**word**` marks something the person types, and `[phrase](part:Name)` marks that placed part in the viewport
 * while the pointer is on the phrase. A step that asks for several things lists them under its text: the first
 * `actionsDone` are ticked, and the next one is the one the ring is on.
 */
export function TutorialStepText({ body, image, video, actions, actionsDone = 0 }: { body: string; image?: string; video?: string; actions?: readonly string[]; actionsDone?: number }): ReactElement {
  return (
    <>
      {image && <StepImage src={image} />}
      {/* the person presses play: a step starts nothing by itself */}
      {video && <video className="tut-image tut-video" data-testid="tutorial-video" src={video} controls playsInline preload="metadata" />}
      {withKeys(body)
        .split('\n\n')
        .map((para, i) => (
          <Paragraph key={i} para={para} />
        ))}
      {actions && (
        <ol className="tut-items tut-actions" data-testid="tutorial-actions">
          {actions.map((text, i) => (
            <li key={i} className={i < actionsDone ? 'done' : i === actionsDone ? 'now' : undefined} aria-current={i === actionsDone ? 'step' : undefined}>
              {marked(text)}
            </li>
          ))}
        </ol>
      )}
    </>
  )
}
