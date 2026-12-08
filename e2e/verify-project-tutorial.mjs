// Verify a project's own tutorial end to end (docs/project-tutorials.md): a .oip that carries one is imported through
// the real file input, the project offers it, and the tour overlay runs it.
//   - the offer lists the tutorial by its title, once
//   - a step with no condition has a Continue button, and shows its picture from the archive's bytes
//   - a step with a condition has no button, rings the place it names, lets the click through to it, and advances
//     only when the person has done the thing (Play pressed for real)
//   - a reload mid-run resumes on the same step, in the same project
//   - the tutorial changes nothing in the document: the scene after the run is the scene before it
//   - Help lists it by name afterwards, and the offer is not made a second time
//   - a tutorial that changes under the open project (a file edited in its folder) shows on the open card
// Run: node e2e/verify-project-tutorial.mjs [--headed]
/* global process, console, window, document, Buffer, structuredClone */
import { startServer } from './_server.mjs'
import { chromium } from 'playwright'
import { strToU8, zipSync } from 'fflate'

const { port: PORT, vite } = await startServer()
const URL = `http://localhost:${PORT}/app/`
const HEADED = process.argv.includes('--headed')

let failures = 0
function check(name, ok, info = '') {
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${info ? `  (${info})` : ''}`)
}

// a 1x1 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')

const TUTORIAL = {
  format: 1,
  title: 'Run the line',
  summary: 'Start and stop the simulation.',
  steps: [
    { title: 'Welcome to the course', text: 'This project walks you through running a line.', image: 'hello.png' },
    { title: 'Press Play', text: 'Start the simulation.', spotlight: 'play', advance: { when: 'running' } },
    { title: 'Press Stop', text: 'Now stop it again.', spotlight: 'stop', advance: { when: 'stopped' }, dim: false },
    { title: 'That is all', text: 'You ran the line and stopped it.' },
  ],
}

function courseOip() {
  const json = (v) => strToU8(JSON.stringify(v, null, 2) + '\n')
  return Buffer.from(
    zipSync({
      'project.json': json({ version: 7, name: 'Course Project', scene: 'scene.json', tutorials: ['tutorials/run-the-line.tutorial.json'] }),
      'scene.json': json({ version: 3, parts: [] }),
      'tutorials/run-the-line.tutorial.json': json(TUTORIAL),
      'tutorials/images/hello.png': new Uint8Array(PNG),
    }),
  )
}

const waitForApp = (page) => page.waitForFunction(() => !!(window.__oip && window.__oip.store && window.__oip.controller), null, { timeout: 60000 })
const title = (page) => page.evaluate(() => document.querySelector('.tut-title')?.textContent ?? '')
const waitTitle = (page, want, timeout = 15000) =>
  page
    .waitForFunction((w) => document.querySelector('.tut-title')?.textContent === w, want, { timeout })
    .then(() => true)
    .catch(() => false)
const sceneText = (page) => page.evaluate(() => JSON.stringify(window.__oip.store.getState().scene.parts))

async function main() {
  const browser = await chromium.launch({ headless: !HEADED, args: ['--enable-unsafe-webgpu', '--disable-features=CalculateNativeWinOcclusion'] })
  const page = await browser.newPage({ viewport: { width: 1600, height: 950 } })
  page.on('pageerror', (e) => {
    failures++
    console.error('FAIL  page error:', e.message)
  })
  page.on('dialog', (d) => void d.accept())
  try {
    await page.goto(URL, { waitUntil: 'domcontentloaded' })
    await waitForApp(page)

    // --- import the course's .oip through the real input: it reloads into the project
    await page.evaluate(() => ((window.__reloadMark = true), undefined))
    await page.setInputFiles('[data-testid="project-import"]', { name: 'course.oip', mimeType: 'application/zip', buffer: courseOip() })
    await page.waitForFunction(() => window.__reloadMark === undefined, null, { timeout: 60000 })
    await waitForApp(page)
    const opened = await page.evaluate(() => ({ name: window.__oip.store.getState().projectName, count: window.__oip.store.getState().tutorialCount }))
    check('the .oip imports with its tutorial', opened.name === 'Course Project' && opened.count === 1, JSON.stringify(opened))

    // --- the offer
    const offered = await page.waitForSelector('[data-testid="project-tutorials"]', { timeout: 15000 }).then(() => true).catch(() => false)
    check('the project offers its tutorial when it opens', offered)
    const row = await page.evaluate(() => document.querySelector('.tut-list-title')?.textContent ?? '')
    check('...by its title', row === 'Run the line', `row="${row}"`)
    const before = await sceneText(page)
    await page.click('[data-testid="project-tutorial-start"]')

    // --- step 1: no condition, so a button; and its picture
    check('Start opens the first step', await waitTitle(page, 'Welcome to the course'), `title="${await title(page)}"`)
    const img = await page.evaluate(async () => {
      const el = document.querySelector('.tut-image')
      if (!el) return null
      await el.decode().catch(() => undefined)
      return { w: el.naturalWidth, scheme: el.src.slice(0, 22) }
    })
    check('the step shows its picture from the archive', img !== null && img.w === 1 && img.scheme === 'data:image/png;base64,', JSON.stringify(img))
    const cta = await page.evaluate(() => document.querySelector('[data-testid="tutorial-cta"]')?.textContent ?? '')
    check('a step with no condition has a Continue button', cta === 'Continue', `cta="${cta}"`)
    await page.click('[data-testid="tutorial-cta"]')

    // --- step 2: a condition, so no button; the ring is on Play and the click goes through to it
    check('Continue moves on', await waitTitle(page, 'Press Play'), `title="${await title(page)}"`)
    // the step is read in the Lesson panel, which covers nothing: no card and no dimmed surround over the app
    const lesson = await page.evaluate(() => {
      const panel = document.querySelector('[data-testid="lesson-panel"]')?.getBoundingClientRect()
      const viewport = document.querySelector('.viewport')?.getBoundingClientRect()
      const apart = !!panel && !!viewport && (panel.left >= viewport.right - 1 || panel.right <= viewport.left + 1 || panel.top >= viewport.bottom - 1)
      return {
        panel: !!panel && panel.width > 0 && panel.height > 0,
        apart,
        card: !!document.querySelector('.tut-card'),
        dim: !!document.querySelector('.tut-dim') || !!document.querySelector('.tut-spotlight:not(.tut-spotlight-clear)'),
        done: document.querySelectorAll('.lesson-step.done').length,
        rows: document.querySelectorAll('.lesson-step').length,
      }
    })
    check('the step is shown in the Lesson panel, beside the viewport', lesson.panel && lesson.apart, JSON.stringify(lesson))
    check('...with no card and nothing dimmed over the app', !lesson.card && !lesson.dim)
    check('...listing every step, the one done ticked', lesson.rows === 4 && lesson.done === 1, `rows=${lesson.rows} done=${lesson.done}`)
    // the ring slides to its target (a 0.12 s transition), so wait for it to arrive
    const covers = () => {
      const spot = document.querySelector('.tut-spotlight')?.getBoundingClientRect()
      const play = document.querySelector('[data-tutorial="play"]')?.getBoundingClientRect()
      return !!spot && !!play && spot.left <= play.left && spot.right >= play.right && spot.top <= play.top && spot.bottom >= play.bottom
    }
    const over = await page.waitForFunction(covers, null, { timeout: 5000 }).then(() => true).catch(() => false)
    const ring = { over, button: await page.evaluate(() => !!document.querySelector('[data-testid="tutorial-cta"]')) }
    check('the step rings the Play button and offers no button of its own', ring.over && !ring.button, JSON.stringify(ring))
    await page.waitForTimeout(600)
    check('...and waits: it does not advance by itself', (await title(page)) === 'Press Play' && !(await page.evaluate(() => window.__oip.store.getState().running)))
    await page.click('[data-tutorial="play"]')
    check('pressing Play for real advances it', await waitTitle(page, 'Press Stop'), `title="${await title(page)}"`)
    check('...and the sim is running because the person ran it', await page.evaluate(() => window.__oip.store.getState().running))

    // --- a reload mid-run resumes on the step (the sim is stopped by the reload, which is that step's condition,
    // so the resume lands on it and passes it)
    await page.evaluate(() => window.__oip.controller.stop())
    check('Stop advances to the last step', await waitTitle(page, 'That is all'), `title="${await title(page)}"`)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await waitForApp(page)
    check('a reload resumes the run on its step', await waitTitle(page, 'That is all'), `title="${await title(page)}"`)
    const resumed = await page.evaluate(() => document.querySelector('.tut-root')?.getAttribute('data-tutorial-run') ?? '')
    check('...as the same tutorial', resumed === 'run-the-line', `run="${resumed}"`)
    const last = await page.evaluate(() => document.querySelector('[data-testid="tutorial-cta"]')?.textContent ?? '')
    check('the last step finishes', last === 'Finish', `cta="${last}"`)
    await page.click('[data-testid="tutorial-cta"]')
    await page.waitForFunction(() => !document.querySelector('.tut-card'), null, { timeout: 5000 }).catch(() => undefined)
    check('Finish closes the tutorial', !(await page.evaluate(() => !!document.querySelector('.tut-card'))))
    check('the tutorial changed nothing in the scene', (await sceneText(page)) === before)

    // --- afterwards: no second offer, and Help lists it
    await page.reload({ waitUntil: 'domcontentloaded' })
    await waitForApp(page)
    await page.waitForTimeout(1500)
    check('the offer is not made a second time', !(await page.evaluate(() => !!document.querySelector('.tut-card'))))
    await page.click('.help-button')
    const help = await page.evaluate(() => [...document.querySelectorAll('[data-testid="help-project-tutorial"]')].map((b) => b.textContent))
    check('Help lists the tutorial by name', help.length === 1 && help[0] === 'Tutorial: Run the line', JSON.stringify(help))
    await page.click('[data-testid="help-project-tutorial"]')
    check('...and starts it from the top', await waitTitle(page, 'Welcome to the course'), `title="${await title(page)}"`)
    // --- the tutorial's file changed under the open project (the folder sync's path): the card follows it
    await page.evaluate(() => {
      const next = structuredClone(window.__oip.store.snapshotProject())
      next.tutorials[0].steps[0].title = 'Welcome, edited'
      window.__oip.store.refreshProject(next, { keepLiveScene: true })
    })
    check('a tutorial changed in the project shows on the open card', await waitTitle(page, 'Welcome, edited'), `title="${await title(page)}"`)
    const cmd = await page.evaluate(async () => {
      const { commandEnabled } = await import('/src/editor/commands.ts')
      return commandEnabled('help.projectTutorials')
    })
    check('the Project Tutorials command is enabled for the menu and the palette', cmd === true)
  } finally {
    await browser.close()
    vite.kill()
  }
  console.log(failures ? `\n${failures} FAILURE(S)\nFAIL verify-project-tutorial` : '\nALL PASS')
  process.exit(failures ? 1 : 0)
}
main().catch((e) => {
  console.error(e)
  process.exit(1)
})
