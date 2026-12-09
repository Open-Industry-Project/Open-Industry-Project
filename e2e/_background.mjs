// Keep a gate's desktop window out of the way of the person at the machine.
//
// An Electron gate launches the real dev shell, which opens a maximized window in front of everything
// and takes the keyboard. With OIP_E2E_BACKGROUND=1 the shell opens it off screen and without focus
// (apps/desktop/main.cjs `backgroundRun`). Playwright drives the page over the debugging protocol, which
// needs neither.
//
// This patches the one entry point every Electron gate uses, so a new gate gets it without doing anything.
// `_server.mjs` imports it for that side effect, like the GPU guard.
//
//   OIP_E2E_SHOW=1            every gate window opens on screen, to watch a run
//   OIP_E2E_BACKGROUND: '0'   in a gate's own launch env, for a gate that checks focus or window state
/* global process */
import { _electron } from 'playwright'

if (!globalThis.__oipBackgroundInstalled) {
  globalThis.__oipBackgroundInstalled = true
  const origLaunch = _electron.launch.bind(_electron)
  _electron.launch = (options = {}, ...rest) => {
    const env = options.env ?? process.env
    if (process.env.OIP_E2E_SHOW === '1' || env.OIP_E2E_BACKGROUND !== undefined) return origLaunch(options, ...rest)
    return origLaunch({ ...options, env: { ...env, OIP_E2E_BACKGROUND: '1' } }, ...rest)
  }
}
