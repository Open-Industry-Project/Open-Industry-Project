import { useState, useSyncExternalStore } from 'react'
import { defineMessages, t } from '../../core/i18n'
import { downloadUpdate, onUpdateNotice, restartToUpdate, updateMessage, updateNotice } from '../desktop/desktopUpdate'

const M = defineMessages('desktopUpdate', {
  notInstalled: 'Updates are for the installed app. This is a local build.',
  checking: 'Checking for updates…',
  current: 'Version {version} is the latest.',
  loading: 'Version {latest} is downloading.',
  ready: 'Version {latest} is ready. It installs when you close the app.',
  available: 'Version {latest} is available.',
  managed: 'Version {latest} is available. This copy is installed for all users, so an administrator has to update it.',
  failed: 'Could not check for updates. ({error})',
  restart: 'Restart Now',
  download: 'Download',
  update: 'Update',
  close: 'Close',
})
const DOWNLOADS = 'https://www.openindustryproject.org/#desktop'

/** Says that a new version of the desktop app is ready, or what Check for Updates found. */
export function DesktopUpdateToast() {
  const notice = useSyncExternalStore(onUpdateNotice, updateNotice)
  const [closed, setClosed] = useState<typeof notice | null>(null)
  const message = updateMessage(notice)
  // Closed for this version. A new version or a new check opens it again.
  const same = closed !== null && closed.asked === notice.asked && closed.state?.latest === notice.state?.latest && closed.state?.phase === notice.state?.phase
  if (!message || closed === notice || (same && !notice.asked)) return null
  const { version = '', latest, error } = notice.state ?? {}
  return (
    <div className="update-toast" role="status" data-testid="desktop-update">
      <span>{t(M[message], { version, latest: latest ?? '', error: error ?? '' })}</span>
      {message === 'ready' && <button onClick={() => void restartToUpdate()}>{t(M.restart)}</button>}
      {message === 'available' && notice.state?.replaces && (
        <button onClick={() => void downloadUpdate().catch((e: unknown) => console.warn('[oip] update', e))}>{t(M.update)}</button>
      )}
      {message === 'available' && !notice.state?.replaces && <button onClick={() => void window.open(DOWNLOADS, '_blank', 'noopener')}>{t(M.download)}</button>}
      <button onClick={() => setClosed(notice)}>{t(M.close)}</button>
    </div>
  )
}
