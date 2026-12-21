// Rust and the compatibility viewport both report uncaptured device errors through
// gpuErrorWatch.ts. A validation error can leave a blank frame without throwing.
import { chromium } from 'playwright'
import { withGpuArgs } from './_gpuArgs.mjs'
import { GpuWatch } from './_gpuWatch.mjs'

const watch = new GpuWatch()

export function gpuGuardReport() {
  return watch.report()
}

// A gate may finish in the same frame as the error. Read once before each way a page can close.
function flushBeforeClose(owner, pages) {
  const close = owner.close.bind(owner)
  owner.close = async (...args) => {
    await Promise.all(pages().map(page => watch.sample(page)))
    return close(...args)
  }
}

const contexts = new WeakSet()
function watchContext(context) {
  if (contexts.has(context)) return context
  contexts.add(context)
  for (const page of context.pages()) watchPage(page)
  context.on('page', watchPage)
  flushBeforeClose(context, () => context.pages())
  return context
}

function watchPage(page) {
  const timer = setInterval(() => void watch.sample(page), 500)
  timer.unref()
  page.once('close', () => clearInterval(timer))
  // Sample on errors before a reload can clear the report. Console text is irrelevant.
  page.on('console', message => { if (message.type() === 'error') void watch.sample(page) })
  flushBeforeClose(page, () => [page])
}

if (!globalThis.__oipGpuGuardInstalled) {
  globalThis.__oipGpuGuardInstalled = true
  const launch = chromium.launch.bind(chromium)
  chromium.launch = async (options) => {
    const browser = await launch(withGpuArgs(options))
    const newContext = browser.newContext.bind(browser)
    browser.newContext = async (...args) => watchContext(await newContext(...args))
    const newPage = browser.newPage.bind(browser)
    browser.newPage = async (...args) => {
      const page = await newPage(...args)
      watchContext(page.context())
      return page
    }
    flushBeforeClose(browser, () => browser.contexts().flatMap(c => c.pages()))
    return browser
  }

  const persistent = chromium.launchPersistentContext.bind(chromium)
  chromium.launchPersistentContext = async (dir, options) => watchContext(await persistent(dir, withGpuArgs(options)))

  process.on('exit', () => {
    const { count, distinct } = watch.report()
    if (!count) return
    console.log('FAIL ', count, 'uncaptured WebGPU error(s)')
    for (const message of distinct) console.log('     ', message)
    if (!process.exitCode) process.exitCode = 1
  })
}
