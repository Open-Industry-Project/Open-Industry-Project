// The Lesson panel: a project's tutorials, read in a dock (docs/project-tutorials.md). With a tutorial running it
// lists the steps, ticks the ones done and shows the current one's text under its title. With none running it lists
// the project's tutorials to start. The run itself is the tour overlay's (tutorial/lessonView.ts): this panel shows
// it and hands the buttons back.

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactElement } from 'react'
import { defineMessages, t } from '../../core/i18n'
import { keymapRev, subscribeKeymap } from '../../core/keymap'
import { isReadableTutorial } from '../../core/project/projectTutorial'
import type { EditorState, EditorStore } from '../store/store'
import { lessonPanelOnScreen, lessonView, subscribeLesson } from '../tutorial/lessonView'
import { requestProjectTutorial, savedProjectTutorialRun } from '../tutorial/session'
import { WALKTHROUGH_ID } from '../tutorial/walkthrough'
import { requestAddToProject } from '../project/addToProject'
import { TutorialOffer, TutorialQuestion, TutorialStepText } from './TutorialStepText'
import { TrashIcon } from './toolbarIcons'

const M = defineMessages('lesson', {
  stepCount: 'Step {n} of {total}',
  end: 'End tutorial',
  close: 'Close',
  restart: 'Restart',
  restartTitle: 'Go back to the first step',
  restartProgramTitle: 'Go back to the first step and put the starting program back. Undo brings yours back.',
  back: 'Back',
  skipStep: 'Skip',
  next: 'Next',
  prevStep: 'Previous step',
  nextStep: 'Next step',
  nextLocked: 'This step moves on when you have done it',
  done: 'Done',
  intro: 'This project comes with a walkthrough. You do each step yourself, and it moves on when you have.',
  none: 'This project has no tutorials.',
  newTutorial: 'New tutorial…',
  remove: 'Remove this tutorial from the project',
  removeConfirm: 'Remove the tutorial "{title}" from the project? This cannot be undone.',
  start: 'Start',
  resume: 'Resume',
  needsNewer: 'Needs a newer version of the app',
  waiting: 'This step moves on when you have done it.',
})

interface LessonPanelProps {
  store: EditorStore
  state: EditorState
}

export function LessonPanel({ store, state }: LessonPanelProps): ReactElement {
  const view = useSyncExternalStore(subscribeLesson, lessonView)
  // step text names keys as {key:…} tokens, so a rebinding re-renders it
  useSyncExternalStore(subscribeKeymap, keymapRev)
  // The overlay draws its card only while no panel is on screen. A panel in a folded column is mounted with no box,
  // so being on screen is having a size.
  // Said before the first paint: the panel and a run's steps can arrive in the same render (lessonCode.ts), and the
  // overlay would draw its card for a frame otherwise.
  const root = useRef<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    const el = root.current
    if (!el) return
    let leave: (() => void) | null = null
    const sync = (): void => {
      const on = el.getClientRects().length > 0 && el.clientHeight > 0
      if (on && !leave) leave = lessonPanelOnScreen()
      else if (!on && leave) {
        leave()
        leave = null
      }
    }
    const ro = new ResizeObserver(sync)
    ro.observe(el)
    sync()
    return () => {
      ro.disconnect()
      leave?.()
    }
  }, [])
  // the current step stays in view as the run moves on
  const current = useRef<HTMLLIElement | null>(null)
  const index = view?.index
  useEffect(() => {
    current.current?.scrollIntoView({ block: 'start' })
  }, [index])

  // The step just passed has its tick drawn large for a moment, so the person sees that what they did was what
  // moved the lesson on. Only a move of one step forward counts: a restart or a resumed run is not a step passed.
  const [justDone, setJustDone] = useState<number | null>(null)
  const reachedBefore = useRef<number | null>(null)
  const reached = view?.reached ?? null
  useEffect(() => {
    const was = reachedBefore.current
    reachedBefore.current = reached
    if (reached === null || was === null || reached !== was + 1) return
    setJustDone(reached - 1)
    const timer = window.setTimeout(() => setJustDone(null), 1500)
    return () => window.clearTimeout(timer)
  }, [reached])

  if (!view) {
    // (state.tutorialCount is why this re-renders when a tutorial file arrives)
    const tutorials = state.tutorialCount > 0 ? store.projectTutorials() : []
    const ran = savedProjectTutorialRun()
    // a room carries no tutorials, and the example project keeps none
    const canAdd = !state.readOnly && !state.collab && !state.demoSession
    return (
      <div className="lesson-panel" ref={root} data-testid="lesson-panel">
        {tutorials.length === 0 ? (
          <p className="lesson-note">{t(M.none)}</p>
        ) : (
          <>
            <p className="lesson-note">{t(M.intro)}</p>
            <ul className="tut-list">
              {tutorials.map((x) => {
                const readable = isReadableTutorial(x)
                const resumes = ran !== null && ran.tutorial === x.id && ran.step > 0
                return (
                  <li key={x.id} className="tut-list-row">
                    <div className="tut-list-text">
                      <span className="tut-list-title">{x.title}</span>
                      {readable && x.summary && <span className="tut-list-summary">{x.summary}</span>}
                      {!readable && <span className="tut-list-summary">{t(M.needsNewer)}</span>}
                    </div>
                    <button className="tut-btn tut-btn-primary" data-testid="lesson-start" disabled={!readable || state.readOnly} onClick={() => requestProjectTutorial(x.id)}>
                      {t(resumes ? M.resume : M.start)}
                    </button>
                    {/* keeping one is not an undo step (store.saveProjectTutorial), so removing one asks first */}
                    {canAdd && (
                      <button
                        className="tut-btn tut-btn-ghost lesson-remove"
                        data-testid="lesson-remove"
                        title={t(M.remove)}
                        aria-label={t(M.remove)}
                        onClick={() => {
                          if (window.confirm(t(M.removeConfirm, { title: x.title }))) store.deleteProjectTutorial(x.id)
                        }}
                      >
                        <TrashIcon size={14} />
                      </button>
                    )}
                  </li>
                )
              })}
            </ul>
          </>
        )}
        {/* where another one starts (commands.ts file.newTutorial); a room carries no tutorials */}
        {canAdd && (
          <button className="tut-btn tut-btn-ghost lesson-new" data-testid="lesson-new" onClick={() => requestAddToProject('tutorial')}>
            {t(M.newTutorial)}
          </button>
        )}
      </div>
    )
  }

  const step = view.steps[view.index]!
  const reviewing = view.index < view.reached
  // Forward goes as far as the person has got. On a step that only has a Continue button it is that button.
  const reads = !reviewing && !!step.cta && !step.question && view.index < view.steps.length - 1
  const canNext = reviewing || reads
  const nextLabel = !reviewing && step.action && step.cta ? step.cta : t(M.nextStep)
  return (
    <div className="lesson-panel" ref={root} data-testid="lesson-panel" data-lesson={view.id} data-lesson-step={view.index}>
      <div className="lesson-head">
        <span className="lesson-title">{view.title}</span>
        <span className="lesson-nav">
          <button type="button" className="lesson-nav-btn" data-testid="lesson-prev" title={t(M.prevStep)} aria-label={t(M.prevStep)} disabled={view.index === 0} onClick={view.back}>
            {/* i18n-ok: an arrow */}
            {'\u2039'}
          </button>
          <span className="tut-step-count">{t(M.stepCount, { n: view.index + 1, total: view.steps.length })}</span>
          <button
            type="button"
            className="lesson-nav-btn"
            data-testid="lesson-next"
            title={canNext ? nextLabel : t(M.nextLocked)}
            aria-label={nextLabel}
            disabled={!canNext}
            onClick={reviewing ? view.next : view.cta}
          >
            {/* i18n-ok: an arrow */}
            {'\u203a'}
          </button>
        </span>
      </div>
      <ol className="lesson-steps">
        {view.steps.map((s, i) => {
          const isCurrent = i === view.index
          const done = i < view.reached
          if (!isCurrent) {
            return (
              <li key={s.id} className={`lesson-step${done ? ' done' : ''}${i === justDone ? ' just-done' : ''}`} data-just-done={i === justDone ? '' : undefined}>
                <button type="button" className="lesson-step-row" disabled={i > view.reached} onClick={() => view.show(i)}>
                  <span className="lesson-mark" aria-label={done ? t(M.done) : undefined}>
                    {/* i18n-ok: a tick mark */}
                    {done ? '✓' : i + 1}
                  </span>
                  <span className="lesson-step-title">{s.title}</span>
                </button>
              </li>
            )
          }
          return (
            <li key={s.id} className={`lesson-step current${done ? ' done' : ''}`} ref={current}>
              <div className="lesson-step-row">
                <span className="lesson-mark">
                  {/* i18n-ok: a tick mark */}
                  {done ? '✓' : i + 1}
                </span>
                <h3 className="tut-title">{s.title}</h3>
              </div>
              <div className="lesson-body">
                <TutorialStepText body={step.body} image={step.image} video={step.video} actions={step.actions} actionsDone={view.actionsDone} />
                {step.question && !reviewing && <TutorialQuestion key={step.id} question={step.question} onRight={view.next} />}
                {!reviewing && (!step.cta || view.waiting) && !step.question && (
                  <p className="lesson-waiting" data-testid="tutorial-waiting">
                    {view.waiting ?? t(M.waiting)}
                  </p>
                )}
                <div className={step.question && !reviewing ? 'lesson-foot in-flow' : 'lesson-foot'}>
                  {view.index > 0 && (
                    <button className="tut-btn tut-btn-ghost" onClick={view.back}>
                      {t(M.back)}
                    </button>
                  )}
                  {!reviewing && step.offer && <TutorialOffer command={step.offer} />}
                  {/* a walkthrough explains, so a step waiting on the line never holds the person */}
                  {!reviewing && view.skip && (step.done || view.waiting) && (
                    <button className="tut-btn tut-btn-ghost" data-testid="tutorial-skip-step" onClick={view.skip}>
                      {t(M.skipStep)}
                    </button>
                  )}
                  {reviewing ? (
                    <button className="tut-btn tut-btn-primary" onClick={view.next}>
                      {t(M.next)}
                    </button>
                  ) : (
                    step.cta && (
                      <button className="tut-btn tut-btn-primary" data-testid="tutorial-cta" onClick={view.cta}>
                        {step.cta}
                      </button>
                    )
                  )}
                </div>
              </div>
            </li>
          )
        })}
      </ol>
      <div className="lesson-end">
        <button className="tut-btn tut-btn-ghost" onClick={view.end}>
          {t(view.id === WALKTHROUGH_ID ? M.close : M.end)}
        </button>
        <button className="tut-btn tut-btn-ghost" data-testid="lesson-restart" title={t(view.hasStart ? M.restartProgramTitle : M.restartTitle)} onClick={view.restart}>
          {t(M.restart)}
        </button>
      </div>
    </div>
  )
}
