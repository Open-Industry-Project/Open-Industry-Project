import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactElement } from 'react'
import { keymapRev, subscribeKeymap } from '../../core/keymap'
import type { IRenderView } from '../../render/api'
import type { EditorController } from '../controller'
import type { EditorState, EditorStore } from '../store/store'
import { isOtherDocumentSlot, SCENE_SLOT, sceneSlotKey, slotDocumentId } from '../project/documentStore'
import { canCreateProject, createNewProject, openProjectById } from '../project/newProject'
import { leaveDemo } from '../project/sceneFile'
import {
  clearProjectTutorialRun,
  clearTutorialProgress,
  consumeTourOnBoot,
  markProjectTutorialsOffered,
  markTourOnBoot,
  markTutorialDone,
  onProjectTutorialRequest,
  onTutorialRequest,
  projectTutorialsOffered,
  saveProjectTutorialRun,
  saveTutorialProgress,
  savedProjectTutorialRun,
  savedTutorialProgress,
  sceneHasWork,
  tutorialDone,
} from '../tutorial/session'
import { lessonCode, loadLessonCode, subscribeLessonCode } from '../tutorial/lessonCode'
import { visibleBox } from '../tutorial/visibleBox'
import { onPointAtPart, type PointedPart } from '../tutorial/pointAt'
import { isReadableTutorial, runnableTutorials } from '../../core/project/projectTutorial'
import { TUTORIAL_STEPS, type TutorialContext, type TutorialStep } from '../tutorial/steps'
import { lessonPanelShown, publishLesson, subscribeLesson, type LessonView } from '../tutorial/lessonView'
import { endWalkthrough, setWalkthroughBusy, subscribeWalkthrough, walkthrough, walkthroughOverlayMounted, WALKTHROUGH_ID } from '../tutorial/walkthrough'
import { TutorialOffer, TutorialQuestion, TutorialStepText } from './TutorialStepText'
import { CloseIcon } from './toolbarIcons'
import { defineMessages, t } from '../../core/i18n'
import { tNodes } from '../i18nNodes'

const M = defineMessages('tutorial', {
  needsEmptyTitle: 'The tour needs an empty project',
  needsEmpty:
    'It builds a line of its own and writes its own program, so it will not start over this one. Clear the layout and program (Project menu), or export this project first.',
  placeHere: 'Place here',
  stepCount: 'Step {n} of {total}',
  stepPassed: 'Step {n} done',
  exit: 'Exit tutorial',
  paused: 'Tutorial paused',
  waiting: 'Your tutorial is waiting in the {project} project. It stays there, so it cannot touch this one.',
  end: 'End tutorial',
  close: 'Close',
  backToTutorial: 'Back to the tutorial',
  skip: 'Skip tour',
  skipStep: 'Skip',
  back: 'Back',
  next: 'Next',
  projectTitle: 'Tutorials in this project',
  projectIntro: 'This project comes with a walkthrough. You do each step yourself, and it moves on when you have.',
  projectLater: 'You can start one later from the Help menu.',
  start: 'Start',
  resume: 'Resume',
  notNow: 'Not now',
  needsNewer: 'Needs a newer version of the app',
  startLabel: 'Start lesson',
  startedTitle: 'The lesson loaded its starting program',
  started: 'Undo brings back the program you had.',
})

/** a project tutorial's steps while the code that makes them has not come: the run waits and shows nothing */
const STEPS_PENDING: TutorialStep[] = []

interface TutorialOverlayProps {
  store: EditorStore
  state: EditorState
  controller: EditorController | null
  view: IRenderView | null
  /**
   * The narrow (phone) layout: no docks, catalog or PLC panel for the app's tour or a project's tutorial to point at,
   * so only an agent's walkthrough runs, on the floating card. App remounts the overlay when the layout changes, so
   * the tour's start and resume on mount happen in the wide layout as they did.
   */
  narrow?: boolean
}

interface Rect {
  x: number
  y: number
  w: number
  h: number
  /** top edge of the dock panel the target sits in, if any - the card must not cover it (see below) */
  dockTop: number | null
  /** space between the target and the ring above and below it (px). A line of a program has its neighbors right
   *  against it, so its ring is drawn closer than a control's, which would cut through the lines beside it. */
  padY: number
  /** The place is scrolled out of sight, and this is where it last showed. The card stays where it was, and no
   *  ring is drawn. */
  out?: true
}

/** the ring's distance from a control, and from a line of text. The ring is drawn 4 px outside this box
 *  (.tut-spotlight's outline and its offset), so the line's is negative: the ring ends 1 px outside the line. */
const RING_PAD = 6
const RING_PAD_LINE = -3

function sameRect(a: Rect | null, b: Rect | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    Math.abs(a.x - b.x) < 0.5 &&
    Math.abs(a.y - b.y) < 0.5 &&
    Math.abs(a.w - b.w) < 0.5 &&
    Math.abs(a.h - b.h) < 0.5 &&
    a.dockTop === b.dockTop &&
    a.padY === b.padY &&
    a.out === b.out
  )
}

/** the step's place is there, but none of it shows: it is scrolled out of the panel it is in */
const OUT_OF_SIGHT = 'out'

/**
 * Resolve a step's spotlight to the first selector currently present in the DOM.
 *
 * This is also the one place a target is scrolled to. The first time an element is the step's place and not all of
 * it shows (a field below the Inspector's fold, a card on the catalog's second row), it is scrolled into view.
 * `scrolled` holds what that was done for since the step came up, so the person may then scroll away from it.
 * A line of the program is left to its editor, which scrolls itself (projectSteps.ts revealProgramLine).
 */
function resolveTarget(step: TutorialStep, scrolled: WeakSet<Element>): Rect | typeof OUT_OF_SIGHT | null {
  const found = step.locate?.() ?? null
  for (const el of [found, ...(step.target ?? []).map((sel) => document.querySelector(sel))]) {
    if (!el) continue
    const whole = el.getBoundingClientRect()
    if (whole.width <= 0 || whole.height <= 0) continue
    // the ring is drawn outside the box: its pad, then the outline and its offset
    const r = visibleBox(el, RING_PAD + 4)
    const cut = r === null || r.width < whole.width - 1 || r.height < whole.height - 1
    if (cut && !scrolled.has(el) && !el.classList.contains('cm-line')) el.scrollIntoView({ block: 'center', behavior: 'smooth' })
    scrolled.add(el)
    // it is the step's place, though out of sight: the next selector is not a stand-in for it
    if (r === null) return OUT_OF_SIGHT
    // A card placed above a target low on screen would cover the rest of that target's dock. For
    // the catalog steps that would hide the tab row the copy tells the user to click ("Open the
    // Devices tab", with the tab behind the card). Remember the dock's top edge so the
    // card can clear the whole panel instead of just the highlighted control.
    const dock = el.closest('.dock')
    const dockTop = dock ? dock.getBoundingClientRect().top : null
    return { x: r.left, y: r.top, w: r.width, h: r.height, dockTop, padY: el.classList.contains('cm-line') ? RING_PAD_LINE : RING_PAD }
  }
  return null
}

/**
 * The slot a run binds to: the open project's scene (documentStore.sceneSlotKey: the document id, and the one
 * scene a project holds). Every project's scene is `scene-1`, so a bare id would let a run parked in one project
 * resume, and commit its steps, in another.
 *
 * Null while a demo view holds the viewport: nothing on screen is the project's then. A run that can't name its
 * slot is not persisted; see `remember`.
 */
function activeSceneId(state: EditorState): string | null {
  return state.demoSession ? null : sceneSlotKey(SCENE_SLOT)
}

// `state` re-renders the overlay on every store change (keeping the card and gating responsive),
// and is read for the scene binding below: which tab is live is render-time truth, not something
// a predicate should re-derive. Everything else reads store.getState() for the freshest scene.
export function TutorialOverlay({ store, state, controller, view, narrow = false }: TutorialOverlayProps): ReactElement | null {
  const [active, setActive] = useState(false)
  const [index, setIndex] = useState(0)
  /** the scene slot this run is building in; the tour drives that scene and no other */
  const [sceneId, setSceneId] = useState<string | null>(null)
  // Furthest step reached this run. `index < maxIndex` means the user pressed Back and is
  // re-reading a step they already completed - see `reviewing` below.
  const [maxIndex, setMaxIndex] = useState(0)
  /** the number of the step just passed, while the card says so */
  const [passed, setPassed] = useState<number | null>(null)
  const reachedBefore = useRef(0)
  const [rect, setRect] = useState<Rect | null>(null)
  // what the current step's gate says it is still waiting for
  const [waiting, setWaiting] = useState<string | null>(null)
  // how many of the current step's actions are done, for a step that lists several
  const [actionsDone, setActionsDone] = useState(0)
  // a placement marker: an on-screen ring (`edge:false`) or, when its world point is off the
  // screen / behind the camera, an arrow at the screen edge pointing toward it (`edge:true`)
  const [hint, setHint] = useState<{ x: number; y: number; label: string; edge: boolean; angle: number } | null>(null)
  /** the placed part a phrase of the step's text was pressed to show; its marker stands in for the step's own */
  const [pointed, setPointed] = useState<PointedPart | null>(null)
  /** the project's tutorial this run walks through, by id; null for the app's own tour */
  const [runId, setRunId] = useState<string | null>(null)
  /** the list of the project's tutorials is up: the offer a project makes when it opens, and Help's way in */
  const [chooser, setChooser] = useState(false)
  // Read from the project on every render, so a tutorial file edited in the project's folder shows on the card
  // without a restart. The array is the project's own and changes only when the project does.
  const projectTutorials = store.projectTutorials()
  // an agent's walkthrough (tutorial/walkthrough.ts): run like a project's tutorial, but the project does not hold it
  const shownWalk = useSyncExternalStore(subscribeWalkthrough, walkthrough)
  const walking = runId === WALKTHROUGH_ID
  const run = useMemo(
    () => (runId === null ? null : walking ? (shownWalk?.tutorial ?? null) : (runnableTutorials(projectTutorials).find((x) => x.id === runId) ?? null)),
    [runId, walking, shownWalk, projectTutorials],
  )
  // What turns a tutorial into steps is fetched for a project that has one (lessonCode.ts; App asks for it). A run
  // that starts or resumes before it has come keeps its place and has no step to show until it does.
  const code = useSyncExternalStore(subscribeLessonCode, lessonCode)
  const steps = useMemo(
    () => (run ? (code ? code.stepsOfTutorial(run, (name) => store.projectTutorialImage(name), walking ? shownWalk?.runs : undefined) : STEPS_PENDING) : TUTORIAL_STEPS),
    [run, store, code, walking, shownWalk],
  )
  const step = steps[index]
  // the clips of a project that is no longer the open one are let go (the list is a new one when the project is)
  useEffect(() => code?.releaseClips((name) => store.projectTutorialImage(name)), [projectTutorials, store, code])
  // step bodies name keys as {key:…} tokens (TutorialStepText), so a rebinding has to re-render the card
  useSyncExternalStore(subscribeKeymap, keymapRev)

  // `completed` is true only from the last step's advance: a button's click hands in its event
  const finish = useCallback(
    (completed?: unknown) => {
      setActive(false)
      setSceneId(null)
      // a walkthrough says how it ended, for the agent that showed it; it was never remembered
      if (runId === WALKTHROUGH_ID) endWalkthrough(completed === true ? 'finished' : 'closed', completed === true ? steps.length - 1 : index)
      // a project's tutorial ends without retiring the app's own tour, which the person may not have seen
      else if (runId !== null) clearProjectTutorialRun()
      else markTutorialDone()
      setRunId(null)
    },
    [runId, steps, index],
  )

  // Persist as we go, so a reload (or a stray navigation) mid-tour resumes here instead of
  // dropping the user with the work half-done and no card, and record which scene "here" is in,
  // so the resume can only ever re-enter the tour's own work (session.ts).
  const remember = useCallback(
    (step: number) => {
      if (runId === WALKTHROUGH_ID) return // not resumed after a reload
      if (runId !== null) {
        if (sceneId) saveProjectTutorialRun({ sceneId, tutorial: runId, step })
        return
      }
      if (sceneId) saveTutorialProgress({ sceneId, step })
      else clearTutorialProgress() // an unbound run (a demo view) has no slot to resume into
    },
    [sceneId, runId],
  )

  const advance = useCallback(() => {
    setIndex((i) => {
      if (i >= steps.length - 1) {
        finish(true)
        return i
      }
      remember(i + 1)
      return i + 1
    })
  }, [finish, remember, steps])

  /**
   * Step back to re-read the previous card. Navigation only: it never touches the scene.
   *
   * It doesn't revert the step's work: the tour commits
   * into the same scene and the same undo stack as everything else the user does, so there is no
   * "step 3 transaction" to roll back. Anything they did in between (moved the conveyor, dropped
   * extra parts, edited the program) would be collateral, and the welcome card promises they keep
   * what they build. Undo is the per-action tool for taking something back; Back moves the card.
   */
  const goBack = useCallback(() => {
    setIndex((i) => {
      if (i <= 0) return i
      remember(i - 1)
      return i - 1
    })
  }, [remember])

  const startTour = useCallback((at: number, boundTo: string | null, tutorial: string | null = null) => {
    // A view-only link blocks placing and committing (store.readOnly), so the tour would open and
    // then dead-end on its first build step: the card says "click the Roller Conveyor" and the
    // click does nothing. The toolbar button and the palette command already refuse through their
    // enablement; this covers the ways in that have no button to disable - the first-visit offer,
    // ?tour=1, and a resumed run.
    // A walkthrough only shows and watches, so it runs in a view-only editor too.
    if (store.getState().readOnly && tutorial !== WALKTHROUGH_ID) return
    if (narrow && tutorial !== WALKTHROUGH_ID) return
    setIndex(at)
    // a fresh start/resume re-bases the high-water mark, or the whole run would open in review mode
    setMaxIndex(at)
    reachedBefore.current = at
    setPassed(null)
    setSceneId(boundTo)
    setRunId(tutorial)
    setChooser(false)
    setActive(true)
  }, [store, narrow])

  /**
   * Put the program back to the one the tutorial starts from, if it carries one and the program differs. One undo
   * step, and a notice says so. Only Start and Restart call this, which the person presses: no step does.
   */
  const loadStartProgram = useCallback(
    (program: string | undefined) => {
      if (program === undefined || store.getState().stProgram === program) return
      store.commitProgram(t(M.startLabel), { source: program })
      store.showSaveNotice(t(M.startedTitle), t(M.started))
    },
    [store],
  )

  /**
   * Start one of the project's tutorials, in the project it belongs to. It resumes where a remembered run of the
   * same tutorial stopped. A tutorial only reads the app's state, so unlike the tour it needs no project of its own.
   */
  const startProjectTutorial = useCallback(
    (id: string) => {
      const s = store.getState()
      const slot = activeSceneId(s)
      const tutorial = runnableTutorials(store.projectTutorials()).find((x) => x.id === id)
      if (!tutorial || slot === null || s.readOnly) return
      // asked for again here, so a fetch that failed when the project opened is tried once more on the person's press
      void loadLessonCode()
      const saved = savedProjectTutorialRun()
      const at = saved && saved.sceneId === slot && saved.tutorial === id && saved.step < tutorial.steps.length ? saved.step : 0
      saveProjectTutorialRun({ sceneId: slot, tutorial: id, step: at })
      // a run from the top starts from the tutorial's own program; a resumed one keeps the person's work
      if (at === 0) loadStartProgram(tutorial.start?.program)
      startTour(at, slot, id)
      // the person asked for the lesson, so its panel comes to the front of wherever they docked it
      store.revealPanel('lesson')
    },
    [startTour, store, loadStartProgram],
  )

  /**
   * Start a run from the top, in a project the tour is allowed to drive.
   *
   * The tour can't run over an existing line: every build step's gate is satisfied by parts that
   * are already there (it only looks for "a conveyor", "a box", "a sensor"), so it would
   * fast-forward through the building and then reach into the user's scene for real - priming an
   * arbitrary existing conveyor for tagging, and overwriting whatever ST program they had.
   *
   * So it runs where nothing of theirs can be touched. A blank project (a first visit, a project made a
   * moment ago) is as good as a new one, and the tour runs right there. Anything else gets a "Tutorial"
   * project of its own, filed beside theirs: creating it reloads into it (newProject.ts), and markTourOnBoot
   * carries the start across, so the tour's line never lands inside whatever they were building.
   *
   * Where no project can be created (a room, a view link, a browser that keeps one project), the tour does not
   * start over their work: it says so. "Empty" includes the program (sceneHasWork).
   */
  const beginFreshRun = useCallback(() => {
    const s = store.getState()
    if (!s.demoSession && !sceneHasWork(s)) {
      startTour(0, activeSceneId(s))
      return
    }
    if (canCreateProject(store)) {
      markTourOnBoot()
      // i18n-ok: the new project's name, which also names its folder
      const failed = (error: string): void => {
        consumeTourOnBoot()
        alert(error)
      }
      void createNewProject(store, 'Tutorial')
        .then((error) => {
          if (error !== null) failed(error) // null: reloading into it
        })
        .catch((e: unknown) => failed(e instanceof Error ? e.message : String(e)))
      return
    }
    if (s.readOnly) return
    store.showSaveNotice(t(M.needsEmptyTitle), t(M.needsEmpty))
  }, [startTour, store])

  // Track the furthest step reached. Derived from `index` so it stays right however the index
  // moved (gate advance, Next, Back, resume).
  useEffect(() => {
    setMaxIndex((m) => (index > m ? index : m))
  }, [index])

  // The card says for a moment that the step before was passed, as the Lesson panel's tick does: the card shows
  // the next step at once, so nothing else on it tells the person that what they did was what moved it on. Only a
  // move of one step forward counts. A start or a resume sets `reachedBefore` itself (startTour).
  useEffect(() => {
    const was = reachedBefore.current
    reachedBefore.current = maxIndex
    if (maxIndex !== was + 1) return
    setPassed(maxIndex)
    const timer = window.setTimeout(() => setPassed(null), 1500)
    return () => window.clearTimeout(timer)
  }, [maxIndex])

  // Re-reading an already-completed step: its gate is satisfied by definition, so leaving the gate
  // armed would bounce the user straight forward again and make Back look broken. Suppress the
  // auto-advance and offer an explicit Next instead.
  const reviewing = index < maxIndex

  /**
   * The run's own scene is not the one on screen: the user switched tabs, or a demo view took the
   * viewport. The tour goes inert rather than following them: its gates read the live scene and
   * its `onEnter` hooks commit to it, so driving someone else's line is not a cosmetic mistake
   * (`primeConveyorTagging` would select their conveyor and turn its comms on, unprompted). The
   * card becomes a way back instead.
   */
  const away = active && sceneId !== null && activeSceneId(state) !== sceneId

  // The run's project is no longer the open one (a folder linked in place, a demo forked into a project of its
  // own): the tour closes here without retiring it, and the run is kept for when that project is open.
  useEffect(() => {
    if (!active || !sceneId) return
    if (!isOtherDocumentSlot(sceneId)) return
    // a walkthrough explained the project that was open, so it ends with it
    if (runId === WALKTHROUGH_ID) {
      finish()
      return
    }
    setActive(false)
    setSceneId(null)
  }, [active, sceneId, state.projectName, runId, finish])

  // Decide once on mount whether to open, and where.
  //   ?tour=1               → always, from the top (the explicit "replay it" URL)
  //   half-finished run     → resume at the saved step, in the scene it was building in
  //   first-timer, blank    → offer from the top, once; the centered welcome card is the offer,
  //                           its Start / Skip tour being the accept / decline
  // The blank-scene condition keeps the tour from interrupting existing work - but it only
  // applies to the offer. A resume ignores it, since by then the tour's own scene is (correctly)
  // full of the parts it just had the user place.
  //
  // ?tour=1 goes through beginFreshRun like the toolbar does, so the explicit replay URL gets the
  // same protection instead of starting over whatever is on screen.
  useEffect(() => {
    // in the narrow layout nothing starts or resumes, and the marks are left for the wide one
    if (narrow) return
    // the tour's own project, just created for it (beginFreshRun): it is blank, so the run starts at the top here
    if (consumeTourOnBoot()) {
      startTour(0, activeSceneId(store.getState()))
      return
    }
    if (new URLSearchParams(location.search).get('tour') === '1') {
      // Consume the param: the landing page links here, and left in the URL a reload mid-run would
      // start another fresh run (the tour's own scene now has work, so beginFreshRun opens a second
      // Tutorial tab) instead of resuming the saved one below.
      try {
        const url = new URL(location.href)
        url.searchParams.delete('tour')
        history.replaceState(history.state, '', url.pathname + url.search + url.hash)
      } catch {
        // best-effort: a stuck param only costs a restart on reload
      }
      beginFreshRun()
      return
    }
    // a run of one of this project's own tutorials: resumed here, in its project, or left for when that one is open
    const ran = savedProjectTutorialRun()
    if (ran && ran.sceneId === sceneSlotKey(SCENE_SLOT) && !store.getState().demoSession) {
      const tutorial = runnableTutorials(store.projectTutorials()).find((x) => x.id === ran.tutorial)
      if (tutorial && ran.step < tutorial.steps.length) {
        startTour(ran.step, ran.sceneId, tutorial.id)
        return
      }
      clearProjectTutorialRun() // the tutorial is gone from the project, or shorter than the run got
    }
    const saved = savedTutorialProgress()
    if (saved && saved.step < TUTORIAL_STEPS.length) {
      // Resume only into the scene the run was building in. Gone (the tab was deleted) means there
      // is nothing to resume, and re-entering over whatever is active is the hazard the binding
      // exists for - so drop the run rather than land it somewhere it doesn't belong.
      if (sceneSlotKey(SCENE_SLOT) === saved.sceneId) {
        startTour(saved.step, saved.sceneId)
        return
      }
      // a run in another project is kept for that project; one whose scene is gone from this one is dropped
      if (!isOtherDocumentSlot(saved.sceneId)) clearTutorialProgress()
    }
    if (tutorialDone()) return
    if (sceneHasWork(store.getState())) return
    // a project that brings tutorials offers those (below), not a tour that builds a line of its own in it
    if (runnableTutorials(store.projectTutorials()).length > 0) return
    // The offer is made once. Retiring it as it is shown means walking past the card (placing a part, a new
    // project, a reload) counts as a decline, so it does not re-offer on every blank project. Start still runs
    // the tour: progress is saved and resumed whatever the done flag says.
    markTutorialDone()
    startTour(0, activeSceneId(store.getState()))
  }, [beginFreshRun, startTour, store, narrow])

  // A project that carries tutorials offers them when it opens, once per project in this browser. It also covers a
  // project that arrives without a reload (a folder linked in place) and a tutorial added to the open one's folder.
  // Not over a run that is about to resume, a demo view, or a view-only link.
  const slotNow = activeSceneId(state)
  useEffect(() => {
    if (narrow || active || state.readOnly || slotNow === null || state.tutorialCount === 0) return
    if (runnableTutorials(store.projectTutorials()).length === 0) return
    if (projectTutorialsOffered(slotNow)) return
    if (savedProjectTutorialRun()?.sceneId === slotNow || savedTutorialProgress()?.sceneId === slotNow) return
    markProjectTutorialsOffered(slotNow)
    const runnable = runnableTutorials(store.projectTutorials())
    // A tutorial that starts on open starts only where that writes nothing: Start puts the starting program back,
    // and an edit is made on the person's press. With a different program open it is offered instead.
    const auto = runnable.find((x) => x.onOpen === 'start')
    if (auto && (auto.start === undefined || auto.start.program === store.getState().stProgram)) {
      startProjectTutorial(auto.id)
      return
    }
    if (runnable.every((x) => x.onOpen === 'quiet')) return
    setChooser(true)
  }, [narrow, active, slotNow, state.readOnly, state.tutorialCount, store, startProjectTutorial])

  // Help's way in (commands.ts help.projectTutorials, the toolbar's Help menu): one tutorial by id, or the list.
  useEffect(() => {
    if (narrow) return
    return onProjectTutorialRequest((id) => {
      if (id === undefined) setChooser(true)
      else startProjectTutorial(id)
    })
  }, [startProjectTutorial, narrow])

  // The run's tutorial left the project (its file was removed), or lost the step the run was on (it was edited
  // shorter): end the run, or show its last step.
  useEffect(() => {
    if (!active || runId === null) return
    if (run === null) {
      setActive(false)
      setSceneId(null)
      setRunId(null)
      if (runId !== WALKTHROUGH_ID) clearProjectTutorialRun()
    } else if (steps !== STEPS_PENDING && index >= steps.length) setIndex(steps.length - 1)
  }, [active, runId, run, index, steps])

  // An agent's walkthrough: each one handed over starts from its first step, and its panel comes to the front. The
  // agent tool refuses while the app's tour or one of the project's tutorials runs (walkthroughRefusal).
  const startedWalk = useRef(0)
  useEffect(() => {
    if (shownWalk === null || shownWalk.seq === startedWalk.current) return
    startedWalk.current = shownWalk.seq
    void loadLessonCode()
    startTour(0, activeSceneId(store.getState()), WALKTHROUGH_ID)
    store.revealPanel('lesson')
  }, [shownWalk, startTour, store])
  useEffect(() => walkthroughOverlayMounted(), [])
  useEffect(() => {
    setWalkthroughBusy(!active || walking ? null : run !== null ? `the tutorial "${run.title}"` : 'the app tour')
    return () => setWalkthroughBusy(null)
  }, [active, walking, run])

  // Toolbar entry point: resume a half-finished run, else start a fresh one (`beginFreshRun`, which
  // owns the "not over their line" rule). Without this, "Skip" on the welcome would retire the tour
  // for good in this browser.
  //
  // A resume goes back to the tour's own scene, switching tabs to get there. That is the button's
  // whole job when a run is parked in another tab: the tour is inert everywhere else (see `away`),
  // so "open the tutorial" has to mean "take me to it", not "start it here".
  useEffect(() => {
    if (narrow) return
    return onTutorialRequest(() => {
      const saved = savedTutorialProgress()
      if (saved && saved.step < TUTORIAL_STEPS.length) {
        if (sceneSlotKey(SCENE_SLOT) === saved.sceneId) {
          // a demo opened over the tour's project is left first: the tour drives the project, not the demo. Leaving
          // reloads into it, and the resume on that boot picks the run up at its step
          if (store.getState().demoSession) {
            leaveDemo()
            return
          }
          startTour(saved.step, saved.sceneId)
          return
        }
        // In a project that is not open: that project is the tour's, so open it - the resume on its boot picks
        // the run up at its step. If it cannot be opened (deleted since), the run is dropped and starts over.
        const doc = slotDocumentId(saved.sceneId)
        if (doc !== null && isOtherDocumentSlot(saved.sceneId) && canCreateProject(store)) {
          const failed = (): void => {
            clearTutorialProgress()
            beginFreshRun()
          }
          void openProjectById(store, doc)
            .then((error) => {
              if (error !== null) failed() // null: reloading into it
            })
            .catch((e: unknown) => {
              console.warn('[oip] reopening the tutorial project failed', e)
              failed()
            })
          return
        }
        // its scene is gone from this project: dropped, and a fresh run
        if (!isOtherDocumentSlot(saved.sceneId)) clearTutorialProgress()
      }
      beginFreshRun()
    })
  }, [beginFreshRun, startTour, store, narrow])

  // Run a step's one-time entry hook (e.g. select a part so the Inspector is primed, or drop the
  // selection before a watching beat).
  //
  // Deferred a frame. The action that advances a step usually has more to do after the
  // store commit that triggered it: placing a part commits (which is what advances the tour) and
  // then selects the new part and re-arms placing mode (placement.ts). Run inline, the hook would
  // lose that race: a hook clearing the selection would clear an empty one and the placement would
  // re-select immediately after, leaving the gizmo on screen. A frame later the burst has settled.
  useEffect(() => {
    if (!active || away || !step?.onEnter || !controller) return
    const hook = step.onEnter
    const raf = requestAnimationFrame(() => hook({ state: store.getState(), store, controller, msOnStep: 0 }))
    return () => cancelAnimationFrame(raf)
  }, [active, away, index, step, controller, store])

  // Gate: re-check the current step's `done` whenever the scene, run state, or program
  // status changes, and advance the moment it's satisfied. This is the whole "active"
  // mechanism - the step waits for the real action, it isn't click-through.
  useEffect(() => {
    if (!active || away || !controller || !step) return
    if (reviewing) return // re-reading a completed step: wait for Next, don't re-fire its gate
    // Per-step clock for gates that wait on the sim rather than on a user action (the closing
    // interlock step). This effect re-runs on every step change, so `enteredAt` is exactly when
    // the current step came up.
    const enteredAt = Date.now()
    // Latch: one part placement fires several store notifications synchronously (transient
    // drag → commit → selection). Without this guard a still-true predicate (e.g. "≥1
    // conveyor") would call advance() once per notification and skip several steps in a
    // single burst, since this effect's closure isn't refreshed until React re-renders.
    let advanced = false
    setWaiting(null)
    setActionsDone(0)
    // what a counting gate compares against (a project tutorial's "a part was placed since this step came up")
    const since = step.begin?.({ state: store.getState(), store, controller, msOnStep: 0 })
    const check = (): void => {
      if (advanced) return
      const ctx: TutorialContext = { state: store.getState(), store, controller, msOnStep: Date.now() - enteredAt, since }
      if (step.done?.(ctx)) {
        advanced = true
        advance()
      } else if (step.waiting) setWaiting(step.waiting(ctx))
      if (step.actionsDone) setActionsDone(step.actionsDone())
    }
    check()
    const unScene = store.subscribeView(check)
    const unProg = controller.onProgramStatus(check)
    // Some gates read live values that don't emit store/program events (e.g. plcWatch.Belt,
    // which changes each PLC scan). Poll so those steps still advance.
    const poll = step.done ? window.setInterval(check, 150) : 0
    return () => {
      unScene()
      unProg()
      if (poll) window.clearInterval(poll)
    }
  }, [active, away, index, controller, step, store, advance, reviewing])

  // Camera-move gate ("Look around"): snapshot the view when the step begins, then advance
  // once it has moved beyond a small epsilon (orbit/pan/zoom all change position or target).
  useEffect(() => {
    if (!active || away || !step?.cameraGate || !view) return
    if (reviewing) return // as with the `done` gates: Back must not be undone by a stray orbit
    const base = view.cameraPose()
    let advanced = false
    let raf = 0
    const moved = (): boolean => {
      const p = view.cameraPose()
      const d =
        Math.abs(p.px - base.px) + Math.abs(p.py - base.py) + Math.abs(p.pz - base.pz) +
        Math.abs(p.tx - base.tx) + Math.abs(p.ty - base.ty) + Math.abs(p.tz - base.tz)
      return d > 0.05
    }
    const loop = (): void => {
      if (!advanced && moved()) {
        advanced = true
        advance()
        return
      }
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [active, away, index, step, view, advance, reviewing])

  // Track the spotlight target every frame so it follows tab switches, scrolling, and
  // layout/resize without any coupling to the components it highlights.
  useEffect(() => {
    if (!active || away || !step) {
      setRect(null)
      return
    }
    let raf = 0
    // kept for as long as this step is up, so coming back to the step scrolls to its target again
    const scrolled = new WeakSet<Element>()
    /** where this step's place last showed */
    let seen: Rect | null = null
    const loop = (): void => {
      const found = resolveTarget(step, scrolled)
      // Scrolled out of sight, the card stays where the place last showed: it would otherwise jump to the middle of
      // the window, and back when the place is scrolled to again.
      const r = found === OUT_OF_SIGHT ? (seen ? { ...seen, out: true as const } : null) : found
      if (found !== OUT_OF_SIGHT) seen = found
      setRect((prev) => (sameRect(prev, r) ? prev : r))
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [active, away, index, step])

  // A phrase of the step's text that names a placed part: the part is marked while the pointer is on the phrase.
  // Pressed, the mark stays a few seconds and a part out of view is framed first. A name no part has marks nothing.
  useEffect(() => {
    if (!active || away || !view || !controller || !code) return
    return onPointAtPart((asked) => {
      if (asked === null) {
        // the pointer left: a mark that was pressed for runs out its time
        setPointed((p) => (p && !p.held ? null : p))
        return
      }
      const ctx = { state: store.getState(), store, controller, msOnStep: 0 }
      const part = code.placedPartNamed(ctx, asked.name)
      const at = code.partPoint(asked.name, asked.node)(ctx)
      if (!part || !at) return
      if (asked.held && !view.worldToScreen(at[0], at[1], at[2]).visible) view.focusOn([part.id])
      // a new object each time, so pressing the same phrase again restarts the clock below
      setPointed({ ...asked })
    })
  }, [active, away, view, controller, store, code])
  useEffect(() => {
    if (pointed === null || !pointed.held) return
    const timer = window.setTimeout(() => setPointed(null), 5000)
    return () => window.clearTimeout(timer)
  }, [pointed])
  useEffect(() => setPointed(null), [index, active])

  // Placement marker: project a step's world "drop it here" point to screen each frame so
  // it tracks the camera. Cleared when the point is off-screen or the step defines none.
  useEffect(() => {
    const hintFn = pointed && code ? code.partPoint(pointed.name, pointed.node) : step?.placementHint
    if (!active || away || !step || !hintFn || !view || !controller) {
      setHint(null)
      return
    }
    const fixedLabel = step.hintLabel ?? t(M.placeHere)
    let raf = 0
    const same = (
      a: { x: number; y: number; label: string; edge: boolean; angle: number } | null,
      b: { x: number; y: number; label: string; edge: boolean; angle: number },
    ): boolean =>
      !!a && a.edge === b.edge && a.label === b.label && Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5 && Math.abs(a.angle - b.angle) < 0.01
    const loop = (): void => {
      const ctx = { state: store.getState(), store, controller, msOnStep: 0 }
      const world = hintFn(ctx)
      const label = pointed ? pointed.label : step.hintPart ? (step.hintPart(ctx) ?? '') : fixedLabel
      if (!world) {
        setHint((prev) => (prev === null ? prev : null))
        raf = requestAnimationFrame(loop)
        return
      }
      const s = view.worldToScreen(world[0], world[1], world[2])
      let next: { x: number; y: number; label: string; edge: boolean; angle: number }
      if (s.visible) {
        // on screen: a ring sits right on the spot
        next = { x: s.x, y: s.y, label, edge: false, angle: 0 }
      } else {
        // off screen / behind the camera: clamp an arrow to the 3D viewport edge (not the
        // window: it must not float over the side panels/toolbar), pointing toward the spot.
        // cameraPose tells us if it's behind us (projection then flips), so we negate the
        // direction in that case to point the user the right way to turn.
        const vp = document.querySelector('.viewport')?.getBoundingClientRect()
        const cx = vp ? vp.left + vp.width / 2 : window.innerWidth / 2
        const cy = vp ? vp.top + vp.height / 2 : window.innerHeight / 2
        const pose = view.cameraPose()
        const dot = (pose.tx - pose.px) * (world[0] - pose.px) + (pose.ty - pose.py) * (world[1] - pose.py) + (pose.tz - pose.pz) * (world[2] - pose.pz)
        let dx = s.x - cx
        let dy = s.y - cy
        if (dot <= 0) {
          dx = -dx
          dy = -dy
        }
        const len = Math.hypot(dx, dy) || 1
        dx /= len
        dy /= len
        const mx = (vp ? vp.width : window.innerWidth) / 2 - 32
        const my = (vp ? vp.height : window.innerHeight) / 2 - 32
        const t = Math.min(mx / (Math.abs(dx) || 1e-6), my / (Math.abs(dy) || 1e-6))
        next = { x: cx + dx * t, y: cy + dy * t, label, edge: true, angle: Math.atan2(dy, dx) }
      }
      setHint((prev) => (same(prev, next) ? prev : next))
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [active, away, index, step, view, controller, store, pointed, code])

  const cardW = 320

  // A project's tutorial is read in the Lesson panel while one is on screen (tutorial/lessonView.ts): the panel
  // covers nothing, where a card sits over the scene or the field it points at. This overlay keeps the ring.
  const inPanel = useSyncExternalStore(subscribeLesson, lessonPanelShown) && runId !== null
  const showStep = useCallback(
    (i: number) => {
      if (i < 0 || i > maxIndex || i >= steps.length) return
      remember(i)
      setIndex(i)
    },
    [maxIndex, steps, remember],
  )
  const restart = useCallback(() => {
    loadStartProgram(run?.start?.program)
    remember(0)
    setIndex(0)
    setMaxIndex(0)
  }, [run, remember, loadStartProgram])
  // The step's button, on the card and in the Lesson panel: its setup if it has one (a walkthrough's run, the tour's
  // one-click wiring), then on. A gated step moves on through `done` instead.
  const pressCta = useCallback(() => {
    if (step?.action && controller) {
      const reason = step.action({ state: store.getState(), store, controller, msOnStep: 0 })
      if (reason) {
        setWaiting(reason)
        return
      }
      if (!step.done) advance()
    } else advance()
  }, [step, controller, store, advance])

  const lesson = useMemo<LessonView | null>(() => {
    if (!active || away || run === null || !step) return null
    return { id: run.id, title: run.title, steps, index, reached: maxIndex, waiting: reviewing ? null : waiting, actionsDone: reviewing ? (step.actions?.length ?? 0) : actionsDone, cta: pressCta, next: advance, back: goBack, show: showStep, restart, hasStart: run.start !== undefined, end: finish, skip: walking ? advance : null }
  }, [active, away, run, step, steps, index, maxIndex, reviewing, waiting, actionsDone, pressCta, advance, goBack, showStep, restart, finish, walking])
  useEffect(() => {
    publishLesson(lesson)
    return () => publishLesson(null)
  }, [lesson])

  // The project's tutorials, listed: the offer made when the project opens, and what Help > Project Tutorials shows.
  if (!active && chooser) {
    const ran = savedProjectTutorialRun()
    return (
      <div className="tut-root">
        <div className="tut-card tut-chooser" data-testid="project-tutorials" style={{ width: 360, left: '50%', top: '50%', transform: 'translate(-50%, -50%)' }}>
          <div className="tut-card-head">
            <h3 className="tut-title">{t(M.projectTitle)}</h3>
            <button className="tut-close" title={t(M.notNow)} onClick={() => setChooser(false)}>
              <CloseIcon />
            </button>
          </div>
          <p className="tut-body">{t(M.projectIntro)}</p>
          <ul className="tut-list">
            {projectTutorials.map((x) => {
              const readable = isReadableTutorial(x)
              const resumes = ran !== null && ran.tutorial === x.id && ran.sceneId === slotNow && ran.step > 0
              return (
                <li key={x.id} className="tut-list-row">
                  <div className="tut-list-text">
                    <span className="tut-list-title">{x.title}</span>
                    {readable && x.summary && <span className="tut-list-summary">{x.summary}</span>}
                    {!readable && <span className="tut-list-summary">{t(M.needsNewer)}</span>}
                  </div>
                  <button className="tut-btn tut-btn-primary" data-testid="project-tutorial-start" disabled={!readable || state.readOnly} onClick={() => startProjectTutorial(x.id)}>
                    {t(resumes ? M.resume : M.start)}
                  </button>
                </li>
              )
            })}
          </ul>
          <p className="tut-body tut-list-note">{t(M.projectLater)}</p>
          <div className="tut-card-foot">
            <button className="tut-btn tut-btn-ghost" onClick={() => setChooser(false)}>
              {t(M.notNow)}
            </button>
          </div>
        </div>
      </div>
    )
  }

  if (!active || !step) return null

  // Parked in another tab: no spotlight, no backdrop, no gate - just the way back. Anchored at the
  // bottom so it stays clear of the scene the user came here to work on, and it can be dismissed
  // outright, since a paused tour they no longer want must not follow them around the project.
  if (away) {
    const tourProject = state.projectName
    // the only way to be away from the tour's own project while it is open is the demo opened over it; leaving it
    // reloads into the project, where the run resumes on its step
    const returnToTour = (): void => leaveDemo()
    return (
      <div className="tut-root">
        <div className="tut-card" style={{ width: cardW, left: '50%', bottom: 28, transform: 'translateX(-50%)' }}>
          <div className="tut-card-head">
            <span className="tut-step-count">{t(M.stepCount, { n: index + 1, total: steps.length })}</span>
            <button className="tut-close" title={t(M.exit)} onClick={finish}>
              <CloseIcon />
            </button>
          </div>
          <h3 className="tut-title">{t(M.paused)}</h3>
          <p className="tut-body">{tNodes(M.waiting, { project: <span className="tut-kbd">{tourProject}</span> })}</p>
          <div className="tut-card-foot">
            <button className="tut-btn tut-btn-ghost tut-skip" onClick={finish}>
              {t(M.end)}
            </button>
            <button className="tut-btn tut-btn-primary" onClick={returnToTour}>
              {t(M.backToTutorial)}
            </button>
          </div>
        </div>
      </div>
    )
  }


  // Tooltip placement: below the target if there's room, else above, else beside it; clamp to the
  // viewport. With no target it's centered or bottom-anchored (welcome / watch).
  let cardStyle: React.CSSProperties
  if (rect) {
    // a typical card's height: enough to decide which side has room, not a layout constant
    const cardH = step.image || step.video ? 360 : 180
    const below = rect.y + rect.h + 12
    // going above, clear the target's whole dock (not just the control) so the card doesn't sit on
    // the panel's own tabs/header - which is where the step's next instruction usually points.
    // The wider gap when clearing a dock keeps the card off its title, which paints above the
    // element's own box.
    const above = rect.dockTop !== null && rect.dockTop < rect.y ? rect.dockTop - 26 : rect.y - 12
    const left = Math.max(12, Math.min(window.innerWidth - cardW - 12, rect.x + rect.w / 2 - cardW / 2))
    // A target too tall to clear either way - a whole panel, when the user has docked the PLC
    // editor down a side column - would put an "above" card off the top of the window. Sit beside
    // it instead, on the roomier side, or failing that inside its foot.
    const roomLeft = rect.x - 12
    const roomRight = window.innerWidth - (rect.x + rect.w) - 12
    if (below + cardH < window.innerHeight) {
      cardStyle = { left, top: below }
    } else if (above - cardH >= 12) {
      cardStyle = { left, bottom: window.innerHeight - above }
    } else if (Math.max(roomLeft, roomRight) >= cardW) {
      const top = Math.max(12, Math.min(window.innerHeight - cardH - 12, rect.y + 12))
      cardStyle = { left: roomLeft >= roomRight ? rect.x - 12 - cardW : rect.x + rect.w + 12, top }
    } else {
      cardStyle = { left, bottom: Math.max(12, window.innerHeight - (rect.y + rect.h) + 12) }
    }
  } else if (walking) {
    // A walkthrough explains the scene, so its card sits at the foot of the viewport, out of the middle of it, and
    // above the narrow layout's panel bar, which is fixed over the viewport's foot.
    const vp = document.querySelector('.viewport')?.getBoundingClientRect()
    const bar = document.querySelector('.mobile-tabbar')?.getBoundingClientRect()
    const foot = Math.min(vp ? vp.bottom : window.innerHeight, bar && bar.height > 0 ? bar.top : window.innerHeight)
    const vpX = vp ? vp.left + vp.width / 2 : window.innerWidth / 2
    cardStyle = { left: vpX, bottom: Math.max(12, window.innerHeight - foot + 16), transform: 'translateX(-50%)' }
  } else if (step.anchor === 'bottom') {
    cardStyle = { left: '50%', bottom: 28, transform: 'translateX(-50%)' }
  } else {
    cardStyle = { left: '50%', top: '50%', transform: 'translate(-50%, -50%)' }
  }

  const stepNo = index + 1
  const total = steps.length

  return (
    <div className="tut-root" data-tutorial-run={runId ?? undefined} data-tutorial-step={index}>
      {rect?.out ? null : rect ? (
        <div
          // `dim: false` keeps the ring and drops the surround (see TutorialStep.dim)
          // and so does a step read in the Lesson panel, which the surround would grey out
          // and so does a walkthrough, which explains what is on screen
          className={`tut-spotlight${step.dim === false || inPanel || walking ? ' tut-spotlight-clear' : ''}`}
          // the surround is a box-shadow, invisible to a hit test: the desktop caption strip reads it from here
          data-strip-dim="shadow"
          style={{ left: rect.x - RING_PAD, top: rect.y - rect.padY, width: rect.w + 2 * RING_PAD, height: rect.h + 2 * rect.padY }}
        />
      ) : (
        // No spotlight: dim the app behind the card, unless the step is asking the user to watch
        // the scene ("The box runs off", the closing run behind the Done card), which a backdrop
        // would grey out.
        // (pointer-events: none hides it from the caption strip's hit test, hence the attribute)
        step.dim !== false && !inPanel && !walking && <div className="tut-dim" data-strip-dim="fill" />
      )}
      {hint &&
        (hint.edge ? (
          <div
            className="tut-edge"
            title={hint.label}
            style={{ left: hint.x, top: hint.y, transform: `translate(-50%, -50%) rotate(${hint.angle}rad)` }}
          />
        ) : (
          <div
            className={`tut-place-marker${pointed || step.hintPart ? ' tut-on-part' : ''}${(pointed ? pointed.node !== undefined : step.hintNode) ? ' tut-on-node' : ''}`}
            data-testid={pointed ? 'tutorial-pointed' : undefined}
            style={{ left: hint.x, top: hint.y }}
          >
            <span className="tut-place-ring" />
            {hint.label !== '' && <span className="tut-place-label">{hint.label}</span>}
          </div>
        ))}
      {!inPanel && <div className="tut-card" style={{ width: cardW, ...cardStyle }}>
        <div className="tut-card-head">
          <span className="tut-step-count">
            {t(M.stepCount, { n: stepNo, total })}
            {passed !== null && (
              <span className="tut-passed" role="status" data-testid="tutorial-step-passed">
                {/* i18n-ok: a tick mark */}
                <span className="tut-passed-tick">✓</span>
                {t(M.stepPassed, { n: passed })}
              </span>
            )}
          </span>
          <button className="tut-close" title={t(M.exit)} onClick={finish}>
            <CloseIcon />
          </button>
        </div>
        <h3 className="tut-title">{step.title}</h3>
        <TutorialStepText body={step.body} image={step.image} video={step.video} actions={step.actions} actionsDone={reviewing ? (step.actions?.length ?? 0) : actionsDone} />
        {step.question && !reviewing && <TutorialQuestion key={step.id} question={step.question} onRight={advance} />}
        {!reviewing && waiting !== null && <p className="lesson-waiting" data-testid="tutorial-waiting">{waiting}</p>}
        <div className="tut-card-foot">
          <button className="tut-btn tut-btn-ghost tut-skip" onClick={finish}>
            {t(walking ? M.close : runId !== null ? M.end : M.skip)}
          </button>
          {index > 0 && (
            <button className="tut-btn tut-btn-ghost" onClick={goBack}>
              {t(M.back)}
            </button>
          )}
          {!reviewing && step.offer && <TutorialOffer command={step.offer} />}
          {/* a walkthrough explains, so a step waiting on the line never holds the person */}
          {walking && !reviewing && (step.done || waiting) && (
            <button className="tut-btn tut-btn-ghost" data-testid="tutorial-skip-step" onClick={advance}>
              {t(M.skipStep)}
            </button>
          )}
          {reviewing ? (
            // Replaces the step's own CTA while re-reading. Those CTAs perform setup
            // (the sensor-tag-and-write-program button), and re-running one would clobber edits the
            // user has made since - the ST buffer especially. The work is already done; the only
            // thing left to offer is a way forward.
            <button className="tut-btn tut-btn-primary" onClick={advance}>
              {t(M.next)}
            </button>
          ) : (
            step.cta && (
              <button className="tut-btn tut-btn-primary" data-testid="tutorial-cta" onClick={pressCta}>
                {step.cta}
              </button>
            )
          )}
        </div>
      </div>}
    </div>
  )
}
