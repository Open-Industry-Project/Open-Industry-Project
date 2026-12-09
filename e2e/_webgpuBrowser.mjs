// Launch a browser that runs the app on WebGPU, without a window in front of the person at the machine.
//
// A plain headless launch uses Chromium's headless shell, which reports a WebGPU adapter and cannot create
// a device (e2e/_gpuArgs.mjs). The full browser in headless mode can. Measured on Windows with an AMD
// adapter, by asking each for a device:
//
//     headless shell (the default)            adapter, no device (dxcompiler.dll is missing)
//     channel 'chromium', headless            device on the real adapter
//     channel 'msedge', headless              device on the real adapter
//
// So a gate that needs WebGPU asks for the full Chromium that Playwright installs, headless. Installed
// Edge is the second choice, because it updates on its own and is not the pinned browser. A headed window
// is the last one, and it opens off screen: the gate needs the adapter, not somebody watching.
//
// Each headless candidate is asked for a device before it is handed back. A browser that launches and
// has no device would make every WebGPU gate skip, where the headed window would have run it.
//
// OIP_E2E_SHOW=1 opens a headed window on screen instead, to watch a gate run.
/* global process, console, navigator */
import { chromium } from 'playwright'

const WEBGPU = '--enable-unsafe-webgpu'
// Chromium stops drawing frames in a window it thinks nobody can see, and an off-screen one counts.
const KEEP_DRAWING = '--disable-features=CalculateNativeWinOcclusion'
const OFF_SCREEN = '--window-position=-32000,-32000'

const withArgs = (args, ...more) => [...args, ...more.filter((a) => !args.includes(a))]

/** True when a page of this browser can create a WebGPU device. The page is routed, so no server is needed. */
async function hasWebGpuDevice(browser) {
  let page
  try {
    page = await browser.newPage()
    // navigator.gpu exists only in a secure context, which about:blank is not
    await page.route('https://webgpu.probe/', (route) => route.fulfill({ contentType: 'text/html', body: '<html></html>' }))
    await page.goto('https://webgpu.probe/', { timeout: 15000 })
    return await page.evaluate(async () => {
      try {
        const adapter = await navigator.gpu?.requestAdapter()
        if (!adapter) return false
        const device = await adapter.requestDevice()
        device.destroy()
        return true
      } catch {
        return false
      }
    })
  } catch {
    return false
  } finally {
    await page?.close().catch(() => {})
  }
}

/**
 * Launch a browser for a gate that needs a WebGPU device. `args` are extra Chromium switches, kept in
 * every mode. Returns the Playwright browser; the mode it runs in is printed once.
 */
export async function launchWebGpu({ args = [] } = {}) {
  if (process.env.OIP_E2E_SHOW !== '1') {
    for (const channel of ['chromium', 'msedge']) {
      let browser
      try {
        browser = await chromium.launch({ channel, headless: true, args: withArgs(args, WEBGPU) })
      } catch {
        continue // that browser is not installed
      }
      if (await hasWebGpuDevice(browser)) {
        console.log(`browser: ${channel} ${browser.version()}, headless, WebGPU device`)
        return browser
      }
      await browser.close().catch(() => {})
    }
  }
  const shown = process.env.OIP_E2E_SHOW === '1'
  const browser = await chromium.launch({ headless: false, args: withArgs(args, WEBGPU, KEEP_DRAWING, ...(shown ? [] : [OFF_SCREEN])) })
  console.log(`browser: chromium ${browser.version()}, headed${shown ? '' : ', off screen'}`)
  return browser
}
