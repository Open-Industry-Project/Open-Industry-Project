import { activeLocale, defineMessages, t } from '../core/i18n'
import { isOipScript, JS_PARTS_END } from '../core/parts/oipSource'
import { getPackage } from '../core/parts/partRegistry'
import type { PartInstance } from '../core/types'

const M = defineMessages('migration', {
  guide: 'Migration guide',
})

export const migrationGuideLabel = () => t(M.guide)

/** The day support for JavaScript parts ends, written for the reader's language. */
export const jsPartsEnd = () => new Date(`${JS_PARTS_END}T00:00`).toLocaleDateString(activeLocale(), { dateStyle: 'long' })

type Page = 'guide' | 'parts' | null
let page: Page = null
const listeners = new Set<() => void>()

export function subscribeMigration(listener: () => void) {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

export const migrationPage = () => page
export const migrationGuideOpen = () => page !== null
export const openMigrationGuide = () => showMigration('guide')
export const openAffectedParts = () => showMigration('parts')
export const closeMigration = () => showMigration(null)

function showMigration(next: Page) {
  page = next
  for (const listener of listeners) listener()
}

/** Converting a definition changes all its placements. Ignore unused library entries. */
export function javaScriptParts(parts: readonly PartInstance[], lookup = getPackage) {
  const groups = new Map<string, { name: string; ids: string[] }>()
  const checked = new Set<string>()
  for (const part of parts) {
    if (part.type !== 'part') continue
    const id = part.packageId
    if (!checked.has(id)) {
      checked.add(id)
      const pkg = lookup(id)
      if (pkg && !isOipScript(pkg.behavior)) groups.set(id, { name: pkg.name, ids: [] })
    }
    groups.get(id)?.ids.push(part.id)
  }
  return groups
}

// Named after the notice's text, so a project that showed the notice without a date shows the dated one once
const storageKey = 'oip-web/js-support-end-notices'
const seen = new Set<string>()

/** As with the Watch list, a document keeps its preference across renames. */
export function noticeSeen(project: string): boolean {
  if (seen.has(project)) return true
  try {
    const keys: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]')
    return Array.isArray(keys) && keys.includes(project)
  } catch {
    return false
  }
}

export function markNoticeSeen(project: string) {
  seen.add(project)
  try {
    const keys: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]')
    const prior = Array.isArray(keys) ? keys.filter(key => typeof key === 'string' && key !== project) : []
    localStorage.setItem(storageKey, JSON.stringify([...prior.slice(-99), project]))
  } catch {
    // Storage can be disabled. The in-memory set still covers repeat runs.
  }
}
