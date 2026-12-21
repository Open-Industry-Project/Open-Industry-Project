/**
 * The build stamp a person can read: the UTC commit date as CalVer and the short commit sha.
 * The web app deploys on every push to main, so the date and commit are its version; the date
 * shows whether a tab is stale (a leftover service worker, or the build a collab room yields over).
 * Shown in Settings > About (components/settings/SettingsWindow.tsx). The ids come from vite.config.ts `define`.
 */

/** `Build 2026.10.6 (7b3f5a0)` - `id` is the short sha (maybe `+dirty`), `time` the commit's unix
 *  seconds (0 without git, when only the id is shown). The date is UTC so every viewer reads the same. */
export function buildLabel(id: string, time: number, dev = false): string {
  const prefix = dev ? 'Dev build' : 'Build'
  if (!(time > 0)) return `${prefix} ${id}`
  const d = new Date(time * 1000)
  const date = `${d.getUTCFullYear()}.${d.getUTCMonth() + 1}.${d.getUTCDate()}`
  return `${prefix} ${date} (${id})`
}

/** this tab's own stamp */
export function currentBuildLabel(): string {
  return buildLabel(__BUILD_ID__, __BUILD_TIME__, import.meta.env.DEV)
}
