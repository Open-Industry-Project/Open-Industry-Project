import { useEffect, useState, type ReactElement } from 'react'
import { defineMessages, t } from '../../core/i18n'

const M = defineMessages('windowControls', {
  group: 'Window controls',
  minimize: 'Minimize',
  maximize: 'Maximize',
  restore: 'Restore',
  close: 'Close',
})

interface NativeWindowControlsProps {
  /** Pop-out panel window name, or empty for the main editor window. */
  panel?: string
  /** Window whose state attributes/events drive the Maximize/Restore icon. */
  targetWin?: Window
}

/**
 * Windows 11 caption buttons rendered inside the unified title-bar row for the
 * native shell (apps/native/src/chromium/frame.rs). Real mouse clicks are routed
 * through WM_NCHITTEST so Maximize hover keeps native Snap Layouts; onClick
 * handles keyboard activation and automated tests.
 */
export function NativeWindowControls({ panel = '', targetWin }: NativeWindowControlsProps): ReactElement | null {
  const win = targetWin ?? window
  const [maximized, setMaximized] = useState(() => win.document.documentElement.hasAttribute('data-window-maximized'))

  useEffect(() => {
    const sync = (): void => setMaximized(win.document.documentElement.hasAttribute('data-window-maximized'))
    sync()
    win.addEventListener('oip-window-state', sync)
    return () => win.removeEventListener('oip-window-state', sync)
  }, [win])

  const api = window.__oipNative?.window
  if (!api) return null

  return (
    <div className="window-controls" role="group" aria-label={t(M.group)} data-testid="window-controls">
      <button
        type="button"
        className="window-control wc-min"
        aria-label={t(M.minimize)}
        title={t(M.minimize)}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => api.minimize(panel)}
      >
        <svg viewBox="0 0 10 10" aria-hidden="true">
          <path d="M0 5H10" stroke="currentColor" strokeWidth="1" fill="none" />
        </svg>
      </button>
      <button
        type="button"
        className="window-control wc-max"
        aria-label={t(maximized ? M.restore : M.maximize)}
        title={t(maximized ? M.restore : M.maximize)}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => api.toggleMaximize(panel)}
      >
        {maximized ? (
          <svg viewBox="0 0 10 10" aria-hidden="true">
            <path d="M2.5 2.5V0.5H9.5V7.5H7.5" stroke="currentColor" strokeWidth="1" fill="none" />
            <rect x="0.5" y="2.5" width="7" height="7" stroke="currentColor" strokeWidth="1" fill="none" />
          </svg>
        ) : (
          <svg viewBox="0 0 10 10" aria-hidden="true">
            <rect x="0.5" y="0.5" width="9" height="9" stroke="currentColor" strokeWidth="1" fill="none" />
          </svg>
        )}
      </button>
      <button
        type="button"
        className="window-control wc-close"
        aria-label={t(M.close)}
        title={t(M.close)}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => api.close(panel)}
      >
        <svg viewBox="0 0 10 10" aria-hidden="true">
          <path d="M0.5 0.5L9.5 9.5M9.5 0.5L0.5 9.5" stroke="currentColor" strokeWidth="1" fill="none" />
        </svg>
      </button>
    </div>
  )
}
