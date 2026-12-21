/**
 * Shipped UI locale packs, loaded on demand so English and unused languages pay no eager-JS cost.
 *
 * Each JSON file maps stable `MessageId` keys (`core/i18n`) to translated strings. Missing keys fall back to
 * English in `core/i18n`. Languages outside this list use the browser's on-device translator
 * (`editor/autoTranslate.ts`).
 */

export const SHIPPED_LOCALES = [
  { tag: 'ar', label: 'العربية' },
  { tag: 'cs', label: 'Čeština' },
  { tag: 'de', label: 'Deutsch' },
  { tag: 'es', label: 'Español' },
  { tag: 'fr', label: 'Français' },
  { tag: 'hi', label: 'हिन्दी' },
  { tag: 'hy', label: 'Հայերեն' },
  { tag: 'id', label: 'Bahasa Indonesia' },
  { tag: 'it', label: 'Italiano' },
  { tag: 'ja', label: '日本語' },
  { tag: 'ka', label: 'ქართული' },
  { tag: 'ko', label: '한국어' },
  { tag: 'nl', label: 'Nederlands' },
  { tag: 'pl', label: 'Polski' },
  { tag: 'pt-BR', label: 'Português (Brasil)' },
  { tag: 'ru', label: 'Русский' },
  { tag: 'th', label: 'ไทย' },
  { tag: 'tr', label: 'Türkçe' },
  { tag: 'uk', label: 'Українська' },
  { tag: 'vi', label: 'Tiếng Việt' },
  { tag: 'zh-CN', label: '简体中文' },
  { tag: 'zh-TW', label: '繁體中文' },
] as const

export type ShippedLocaleTag = (typeof SHIPPED_LOCALES)[number]['tag']

export type LocaleDict = Readonly<Record<string, string>>

const LOADERS: Readonly<Record<ShippedLocaleTag, () => Promise<{ default: LocaleDict }>>> = {
  ar: () => import('./locale-ar.json'),
  cs: () => import('./locale-cs.json'),
  de: () => import('./locale-de.json'),
  es: () => import('./locale-es.json'),
  fr: () => import('./locale-fr.json'),
  hi: () => import('./locale-hi.json'),
  hy: () => import('./locale-hy.json'),
  id: () => import('./locale-id.json'),
  it: () => import('./locale-it.json'),
  ja: () => import('./locale-ja.json'),
  ka: () => import('./locale-ka.json'),
  ko: () => import('./locale-ko.json'),
  nl: () => import('./locale-nl.json'),
  pl: () => import('./locale-pl.json'),
  'pt-BR': () => import('./locale-pt-BR.json'),
  ru: () => import('./locale-ru.json'),
  th: () => import('./locale-th.json'),
  tr: () => import('./locale-tr.json'),
  uk: () => import('./locale-uk.json'),
  vi: () => import('./locale-vi.json'),
  'zh-CN': () => import('./locale-zh-CN.json'),
  'zh-TW': () => import('./locale-zh-TW.json'),
}

const BY_LOWER = new Map<string, ShippedLocaleTag>(SHIPPED_LOCALES.map((l) => [l.tag.toLowerCase(), l.tag]))

const BY_BASE = new Map<string, ShippedLocaleTag>([
  ['ar', 'ar'],
  ['cs', 'cs'],
  ['de', 'de'],
  ['es', 'es'],
  ['fr', 'fr'],
  ['hi', 'hi'],
  ['hy', 'hy'],
  ['id', 'id'],
  ['it', 'it'],
  ['ja', 'ja'],
  ['ka', 'ka'],
  ['ko', 'ko'],
  ['nl', 'nl'],
  ['pl', 'pl'],
  ['pt', 'pt-BR'],
  ['ru', 'ru'],
  ['th', 'th'],
  ['tr', 'tr'],
  ['uk', 'uk'],
  ['vi', 'vi'],
])

const RTL_BASES = new Set(['ar', 'fa', 'he', 'ur'])

export function isRtlLocale(tag: string | null | undefined): boolean {
  if (!tag) return false
  try {
    return RTL_BASES.has(new Intl.Locale(tag.trim()).language.toLowerCase())
  } catch {
    return false
  }
}

export function isShippedLocaleTag(value: string | null | undefined): value is ShippedLocaleTag {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(LOADERS, value)
}

/**
 * Map a BCP-47 browser or preference tag to one of our shipped locale packs, or null when none fits.
 * Traditional Chinese (`zh-Hant`, `zh-TW`, `zh-HK`, `zh-MO`) resolves to `zh-TW`, separate from Simplified (`zh-CN`).
 */
export function resolveShippedLocale(tag: string | null | undefined): ShippedLocaleTag | null {
  if (!tag) return null
  const trimmed = tag.trim()
  if (!trimmed) return null
  const exact = BY_LOWER.get(trimmed.toLowerCase())
  if (exact) return exact
  try {
    const loc = new Intl.Locale(trimmed)
    const lang = loc.language.toLowerCase()
    if (lang === 'zh') {
      const script = loc.script?.toLowerCase()
      const region = loc.region?.toUpperCase()
      if (script === 'hant' || region === 'TW' || region === 'HK' || region === 'MO') return 'zh-TW'
      if (script === 'hans' || region === 'CN' || region === 'SG' || (!script && !region)) return 'zh-CN'
      return null
    }
    return BY_BASE.get(lang) ?? null
  } catch {
    return null
  }
}

export async function loadShippedLocale(tag: ShippedLocaleTag): Promise<LocaleDict> {
  const mod = await LOADERS[tag]()
  return mod.default
}
