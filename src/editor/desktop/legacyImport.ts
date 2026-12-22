// Brings over what the earlier (Electron) desktop app kept: its projects, their models and its settings. The host
// reads a copy of that app's profile (apps/native/src/legacy.rs), and this stores the records before the editor
// boots. Nothing here replaces anything: a project, a model or a setting this app already has stays as it is.

import { defineMessages, t } from '../../core/i18n'
import type { EditorStore } from '../store/store'
import { listDocuments, mintDocumentId } from '../project/documentStore'
import { CURRENT_DOC_KEY, writeRowText } from '../project/libraryDb'
import { storeAssetBytes } from '../project/localAssets'

const M = defineMessages('legacyImport', {
  done: 'Projects brought over',
  count: { one: '{count} project from the earlier desktop app is now in Projects.', other: '{count} projects from the earlier desktop app are now in Projects.' },
  kept: 'The earlier app still has its own copy.',
  lost: { one: '{count} item could not be read and stays only in the earlier app.', other: '{count} items could not be read and stay only in the earlier app.' },
  failed: 'Earlier projects not brought over',
  inUse: 'The earlier desktop app is still open. Close it and start this app again to bring its projects over.',
  retry: 'Nothing was lost: the earlier app still has them. This app tries again at its next start. ({reason})',
})

interface Item { n: number; kind: 'local' | 'row' | 'asset' | 'lost'; id: string }
interface Status {
  phase: 'none' | 'inUse' | 'reading' | 'ready' | 'failed' | 'done'
  count?: number
  items?: Item[]
  /** documents whose folder another project here already has */
  claimed?: string[]
  error?: string
}
/** What to say once the editor is up. It outlives the reload in sessionStorage. */
type Outcome = { projects: number; lost: number } | { inUse: true } | { failed: string }

const OUTCOME_KEY = 'oip-web/legacy-import'
/** The page has sent no record for this long: something is wrong with it. */
const STALLED_MS = 30_000

// What a document or a browser session owns, not a preference. The project keys are handled by themselves below.
const NOT_SETTINGS = new Set([
  CURRENT_DOC_KEY, 'oip-web/autosave', 'oip-web/autosave-doc', 'oip-web/st-program', 'oip-web/st-program-doc', 'oip-web/st-scan-ms',
  'oip-web/user-packages', 'oip-web/storage-asked', 'oip-web/bench-last', 'oip-web/seed-room', 'oip-web/no-lockdown', 'oip-web/clipboard',
  'oip-web/split-off', 'oip-web/shared-projects',
])
const JOURNAL = 'oip-web/project-journal/'

/** The settings of the earlier app this one has no value for. */
export function settingsToKeep(old: Record<string, string>, has: (key: string) => boolean): [string, string][] {
  return Object.entries(old).filter(([key]) => key.startsWith('oip') && !key.startsWith('oip-web/project') && !NOT_SETTINGS.has(key) && !has(key))
    .concat(Object.entries(old).filter(([key]) => key.startsWith('oip-web/project-tutorial') && !has(key)))
}

/** Both apps' shared projects. The records hold the owner tokens of their rooms, so neither list may win whole. */
export function mergeShared(old: string | undefined, mine: string | null): string | null {
  const list = (text: string | null | undefined): { room?: unknown }[] => {
    try {
      const v = JSON.parse(text ?? '[]') as unknown
      return Array.isArray(v) ? v : []
    } catch {
      return []
    }
  }
  const have = list(mine)
  const more = list(old).filter((e) => typeof e?.room === 'string' && !have.some((h) => h.room === e.room))
  return more.length > 0 ? JSON.stringify([...have, ...more]) : null
}

function behindOf(text: string | undefined): { doc?: unknown; since?: unknown } | null {
  try {
    return JSON.parse(text ?? 'null') as { doc?: unknown; since?: unknown } | null
  } catch {
    return null
  }
}

/**
 * The text of projects that localStorage holds newer than the library: a page closed with a write pending
 * (projectFile.keepPendingWrite), or a build from before the library held the working copy.
 */
export function newerTexts(old: Record<string, string>, updatedAt: (doc: string) => number | undefined): Map<string | null, string> {
  const out = new Map<string | null, string>()
  const local = old['oip-web/project']
  if (local !== undefined) {
    const doc = old[CURRENT_DOC_KEY] ?? null
    const behind = behindOf(old['oip-web/project-behind'])
    // its saves were refused for quota, and the row was written after that
    const rowIsNewer = doc !== null && behind?.doc === doc && typeof behind.since === 'number' && (updatedAt(doc) ?? 0) > behind.since
    if (!rowIsNewer) out.set(doc, local)
  }
  for (const [key, text] of Object.entries(old)) if (key.startsWith(JOURNAL)) out.set(key.slice(JOURNAL.length), text)
  return out
}

/** A project's name, or null when the text is not one. */
function projectName(text: string): string | null {
  try {
    const p = JSON.parse(text) as { name?: unknown; scene?: unknown; scenes?: unknown } | null
    if (!p || typeof p !== 'object' || (!p.scene && !p.scenes)) return null
    return typeof p.name === 'string' && p.name !== '' ? p.name : 'Untitled Project'
  } catch {
    return null
  }
}

function setLocal(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch { /* full: this setting starts at its default */ }
}

async function store(status: Status, item: (n: number) => Promise<Uint8Array>): Promise<{ projects: number; lost: number }> {
  const items = status.items ?? []
  const claimed = new Set(status.claimed ?? [])
  const read = async (n: number): Promise<string> => new TextDecoder().decode(await item(n))
  const failed = (): Error => Error('this app would not store a project')
  let lost = items.filter((i) => i.kind === 'lost').length
  let projects = 0

  const localItem = items.find((i) => i.kind === 'local')
  const old = localItem ? (JSON.parse(await read(localItem.n)) as Record<string, string>) : {}
  // Chromium replaces a damaged database with an empty one. The open project's id says that there was one.
  if (old[CURRENT_DOC_KEY] !== undefined && !items.some((i) => i.kind !== 'local')) throw Error('its project storage is empty or damaged')
  // models first, so a project never names one that is not here yet
  for (const i of items) if (i.kind === 'asset' && !(await storeAssetBytes(i.id, await item(i.n)))) lost++

  const have = new Set((await listDocuments()).map((d) => d.id))
  const rows = new Map<string, { name: string; updatedAt: number; text: string }>()
  const write = async (id: string, row: { name: string; updatedAt: number; text: string }): Promise<void> => {
    if (!(await writeRowText(id, row.name, row.text, row.updatedAt || Date.now()))) throw failed()
    projects++
  }
  const dates = new Map<string, number>()
  const rowItems = items.filter((i) => i.kind === 'row' && !have.has(i.id) && !claimed.has(i.id))
  // Only a row that localStorage may replace is held in memory. The others are stored as they are read.
  const named = new Set([...newerTexts(old, () => undefined).keys()])
  for (const i of rowItems) {
    const row = JSON.parse(await read(i.n)) as { name: string; updatedAt: number; text: string }
    dates.set(i.id, row.updatedAt)
    if (named.has(i.id)) rows.set(i.id, row)
    else await write(i.id, row)
  }
  for (const [doc, text] of newerTexts(old, (id) => dates.get(id))) {
    if (doc !== null && (have.has(doc) || claimed.has(doc))) continue
    const name = projectName(text)
    const id = doc ?? mintDocumentId()
    if (name !== null) rows.set(id, { name, updatedAt: rows.get(id)?.updatedAt ?? Date.now(), text })
    else lost++
  }
  for (const [id, row] of rows) await write(id, row)

  for (const [key, value] of settingsToKeep(old, (key) => localStorage.getItem(key) !== null)) setLocal(key, value)
  const shared = mergeShared(old['oip-web/shared-projects'], localStorage.getItem('oip-web/shared-projects'))
  if (shared !== null) setLocal('oip-web/shared-projects', shared)
  // the earlier app's open project opens here too, when this app has none
  const open = old[CURRENT_DOC_KEY]
  if (open !== undefined && localStorage.getItem(CURRENT_DOC_KEY) === null && (rows.has(open) || rowItems.some((i) => i.id === open))) {
    setLocal(CURRENT_DOC_KEY, open)
  }
  return { projects, lost }
}

function remember(outcome: Outcome): void {
  try {
    sessionStorage.setItem(OUTCOME_KEY, JSON.stringify(outcome))
  } catch { /* the import still stands, and only its notice is missing */ }
}

/** Before the boot. True when something was stored: the page has to load again to start from it. */
export async function importLegacyProfile(token: string): Promise<boolean> {
  const ask = async (body: object): Promise<Response> => {
    const r = await fetch('/__native/' + token + '/legacy', { method: 'POST', body: JSON.stringify(body) })
    if (!r.ok) throw Error('import request failed (' + r.status + ')')
    return r
  }
  const call = async (action: string): Promise<Status> => (await ask({ action })).json() as Promise<Status>
  try {
    let status = await call('begin')
    let count = -1
    let since = performance.now()
    while (status.phase === 'reading') {
      if (status.count !== count) {
        count = status.count ?? 0
        since = performance.now()
      } else if (performance.now() - since > STALLED_MS) throw Error('its storage did not open')
      await new Promise((resolve) => setTimeout(resolve, 50))
      status = await call('status')
    }
    if (status.phase === 'inUse') return remember({ inUse: true }), false
    if (status.phase === 'failed') throw Error(status.error)
    if (status.phase !== 'ready') return false
    const result = await store(status, async (n) => new Uint8Array(await (await ask({ action: 'item', n })).arrayBuffer()))
    const end = await call('finish')
    if (end.phase !== 'done') throw Error(end.error)
    remember(result)
    return true
  } catch (e) {
    remember({ failed: e instanceof Error ? e.message : String(e) })
    return false
  }
}

/** Once the editor is up: say what came over, or why nothing did. */
export function tellLegacyImport(editor: EditorStore): void {
  let outcome: Outcome | null = null
  try {
    outcome = JSON.parse(sessionStorage.getItem(OUTCOME_KEY) ?? 'null') as Outcome | null
    sessionStorage.removeItem(OUTCOME_KEY)
  } catch { /* nothing to say */ }
  if (!outcome) return
  if ('inUse' in outcome) return editor.showSaveNotice(t(M.failed), t(M.inUse), undefined, { stay: true })
  if ('failed' in outcome) return editor.showSaveNotice(t(M.failed), t(M.retry, { reason: outcome.failed }), undefined, { stay: true })
  const { projects, lost } = outcome
  if (projects === 0 && lost === 0) return
  const parts = [...(projects > 0 ? [t(M.count, { count: projects })] : []), ...(lost > 0 ? [t(M.lost, { count: lost })] : []), ...(projects > 0 ? [t(M.kept)] : [])]
  editor.showSaveNotice(t(projects > 0 ? M.done : M.failed), parts.join(' '), undefined, { stay: true })
}
