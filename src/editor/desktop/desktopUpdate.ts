// Updates of the installed desktop app. The host looks for them and downloads them (apps/native/src/update.rs) and
// fires `oip-update` when its state changed. This keeps that state for the notice (DesktopUpdateToast).

export interface UpdateState {
  /** the installed version */
  version: string
  phase: 'idle' | 'checking' | 'current' | 'available' | 'loading' | 'ready' | 'failed'
  latest: string | null
  error: string | null
  /** installed for all users of the computer: an administrator updates it */
  managed: boolean
  /** the app can install an update itself: a person's own copy on Windows */
  replaces: boolean
  /** updates download by themselves and install when the app closes; otherwise only after Update */
  automatic: boolean
}

export interface UpdateNotice {
  /** null: this build was not installed, so it has no updates */
  state: UpdateState | null
  /** someone chose Check for Updates, and hears any answer */
  asked: boolean
}

export type UpdateMessage = 'notInstalled' | 'checking' | 'current' | 'loading' | 'ready' | 'available' | 'managed' | 'failed'

/** What to say, or null for nothing. A check that nobody asked for speaks only when there is something to do. */
export function updateMessage({ state, asked }: UpdateNotice): UpdateMessage | null {
  if (!state) return asked ? 'notInstalled' : null
  if (state.phase === 'ready') return 'ready'
  if (state.phase === 'available') return state.managed ? (asked ? 'managed' : null) : 'available'
  return asked && state.phase !== 'idle' ? state.phase : null
}

let notice: UpdateNotice = { state: null, asked: false }
const listeners = new Set<() => void>()

function set(next: UpdateNotice): void {
  notice = next
  for (const fn of listeners) fn()
}

async function ask(action: 'state' | 'check' | 'update' | 'restart' | 'automatic', on?: boolean): Promise<UpdateState | null> {
  const res = await fetch(`/__native/${window.__oipNative!.token}/update`, { method: 'POST', body: JSON.stringify({ action, on }) })
  if (!res.ok) throw Error(`Update request failed (${res.status})`)
  return (await res.json()) as UpdateState | null
}

const refresh = (): void => void ask('state').then((state) => set({ ...notice, state }), (e: unknown) => console.warn('[oip] update', e))

export const updateNotice = (): UpdateNotice => notice

export function onUpdateNotice(fn: () => void): () => void {
  if (listeners.size === 0) {
    window.addEventListener('oip-update', refresh)
    refresh()
  }
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
    if (listeners.size === 0) window.removeEventListener('oip-update', refresh)
  }
}

export async function checkForUpdates(): Promise<void> {
  set({ state: await ask('check'), asked: true })
}

/** Download the available version. It counts as asked for, so its progress and any failure are shown. */
export async function downloadUpdate(): Promise<void> {
  set({ state: await ask('update'), asked: true })
}

/** The host keeps this choice, since it installs updates after the page has gone. */
export async function setAutomaticUpdates(on: boolean): Promise<void> {
  set({ ...notice, state: await ask('automatic', on) })
}

/** The app closes as from its window, so the project is saved first. The installer then starts the new version. */
export async function restartToUpdate(): Promise<void> {
  await ask('restart')
  window.__oipNative?.window?.close('')
}
