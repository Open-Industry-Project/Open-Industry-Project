// A part's own translations (docs/part-authoring-guide.md "Translations"). In memory, and in a document that is one
// JSON text, they are the package's `locales`: a language tag to its text. In a part folder each language is a file,
// which the manifest names the way it names an asset file (partAssets.ts):
//
//   parts/<slug>/manifest.json          "locales": { "zh-CN": "locales/zh-CN.json" }
//   parts/<slug>/locales/zh-CN.json     { "name": "...", "params": { "speed": { "label": "..." } } }
//
// Translations are display text. Ids, tags, exports, logs and the simulation read the base text, so nothing here may
// reach them: the editor asks for a translation where it draws a label (editor/partText.ts).

import type { PackageProblem, PartLocale, PartPackage } from './partPackage'

/** The directory, inside a part folder, that holds its translations. */
export const PART_LOCALES_DIR = 'locales'

const TAG = '[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*'
const LOCALE_TAG = new RegExp(`^${TAG}$`)
const LOCALE_PATH = new RegExp(`^${PART_LOCALES_DIR}/${TAG}\\.json$`)

/** Is `path` (relative to a part folder) where this format keeps a translation? */
export function isPartLocalePath(path: string): boolean {
  return LOCALE_PATH.test(path)
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** The manifest's `locales` with each file it names read in. `locales` itself when it names none. */
export function joinLocales(
  locales: unknown,
  read: (path: string) => Uint8Array | string | undefined,
): { locales: unknown; error?: undefined } | { error: string } {
  if (!isObject(locales) || !Object.values(locales).some((v) => typeof v === 'string')) return { locales }
  const out: Record<string, unknown> = {}
  for (const [tag, value] of Object.entries(locales)) {
    if (typeof value !== 'string') {
      out[tag] = value
      continue
    }
    if (!isPartLocalePath(value)) return { error: `locales "${tag}": "${value}" is not a translation file path (locales/<language>.json)` }
    const contents = read(value)
    if (contents === undefined) return { error: `locales "${tag}": file "${value}" not found in the part folder` }
    try {
      const text = typeof contents === 'string' ? contents : new TextDecoder().decode(contents)
      out[tag] = JSON.parse(text.replace(/^\uFEFF/, ''))
    } catch {
      return { error: `locales "${tag}": "${value}" is not valid JSON` }
    }
  }
  return { locales: out }
}

/** The inverse, for a writer: each translation as a file, and the manifest naming it. */
export function splitLocaleFiles<M extends { locales?: Record<string, PartLocale | string> }>(manifest: M): { manifest: M; files: { path: string; text: string }[] } {
  const files: { path: string; text: string }[] = []
  if (!manifest.locales) return { manifest, files }
  const locales: Record<string, PartLocale | string> = {}
  for (const [tag, value] of Object.entries(manifest.locales)) {
    const path = `${PART_LOCALES_DIR}/${tag}.json`
    if (typeof value === 'string' || !isPartLocalePath(path)) {
      locales[tag] = value
      continue
    }
    files.push({ path, text: JSON.stringify(value, null, 2) + '\n' })
    locales[tag] = path
  }
  return { manifest: { ...manifest, locales }, files }
}

/** The most characters one translated text may hold. */
const MAX_TEXT = 2000

/** What is wrong with a package's `locales`. Keys that match nothing in the part are advice, not an error
 *  ({@link unusedLocaleKeys}). */
export function validateLocales(locales: unknown, problems: PackageProblem[]): void {
  if (locales === undefined) return
  const bad = (field: string, message: string): void => void problems.push({ field, message })
  const text = (v: unknown, field: string): void => {
    if (v !== undefined && (typeof v !== 'string' || v.trim() === '' || v.length > MAX_TEXT)) bad(field, `must be a non-empty string of at most ${MAX_TEXT} characters`)
  }
  const texts = (v: unknown, field: string): void => {
    if (v === undefined) return
    if (!isObject(v)) return bad(field, 'must be an object of texts')
    for (const [k, x] of Object.entries(v)) text(x ?? null, `${field}.${k}`)
  }
  const known = (v: Record<string, unknown>, field: string, keys: readonly string[]): void => {
    for (const k of Object.keys(v)) if (!keys.includes(k)) bad(`${field}.${k}`, `is not a translated field (${keys.join(', ')})`)
  }
  if (!isObject(locales)) return bad('locales', 'must map a language tag to its translations')
  const seen = new Set<string>()
  for (const [tag, value] of Object.entries(locales)) {
    const at = `locales.${tag}`
    if (!LOCALE_TAG.test(tag)) bad(at, 'must be a language tag such as "de" or "zh-CN"')
    // two spellings of one tag would be one file on a disk that ignores case
    if (seen.has(tag.toLowerCase())) bad(at, 'names a language twice')
    seen.add(tag.toLowerCase())
    if (!isObject(value)) {
      bad(at, 'must be an object of translations')
      continue
    }
    known(value, at, ['name', 'description', 'params', 'text'])
    text(value.name, `${at}.name`)
    text(value.description, `${at}.description`)
    texts(value.text, `${at}.text`)
    if (value.params === undefined) continue
    if (!isObject(value.params)) {
      bad(`${at}.params`, 'must map a param to its translations')
      continue
    }
    for (const [key, p] of Object.entries(value.params)) {
      const pat = `${at}.params.${key}`
      if (!isObject(p)) {
        bad(pat, 'must be an object of translations')
        continue
      }
      known(p, pat, ['label', 'desc', 'options'])
      text(p.label, `${pat}.label`)
      text(p.desc, `${pat}.desc`)
      texts(p.options, `${pat}.options`)
    }
  }
}

/** Translations of a setting or an option the part does not have: a typo, or left behind by a rename. */
export function unusedLocaleKeys(pkg: Pick<PartPackage, 'locales' | 'params'>): string[] {
  const out: string[] = []
  for (const [tag, locale] of Object.entries(pkg.locales ?? {})) {
    for (const [key, p] of Object.entries(locale.params ?? {})) {
      const spec = Object.hasOwn(pkg.params, key) ? pkg.params[key] : undefined
      if (!spec) {
        out.push(`${tag}: params.${key}`)
        continue
      }
      const values = new Set((spec.type === 'enum' && Array.isArray(spec.options) ? spec.options : []).map((o) => String(o.value)))
      for (const value of Object.keys(p.options ?? {})) if (!values.has(value)) out.push(`${tag}: params.${key}.options.${value}`)
    }
  }
  return out
}

/** `pkg` without its translated names, for a part given a new name: the old translations name the old part. */
export function withoutLocalizedNames<P extends Pick<PartPackage, 'locales'>>(pkg: P): P {
  if (!pkg.locales || !Object.values(pkg.locales).some((l) => l.name !== undefined)) return pkg
  const locales = Object.fromEntries(Object.entries(pkg.locales).map(([tag, { name: _name, ...rest }]) => [tag, rest] as const).filter(([, l]) => Object.keys(l).length > 0))
  const { locales: _old, ...rest } = pkg
  return (Object.keys(locales).length > 0 ? { ...rest, locales } : rest) as P
}

/** The language and the script a tag is written in: 'zh-HK' and 'zh-TW' share one, 'zh-CN' does not. */
function written(tag: string): string {
  try {
    const l = new Intl.Locale(tag).maximize()
    return `${l.language}-${l.script ?? ''}`
  } catch {
    return tag.toLowerCase()
  }
}

/** The part's translations for the language `tag`: that tag's, else those of the same written language. */
export function localeOf(locales: Record<string, PartLocale> | undefined, tag: string): PartLocale | undefined {
  if (!locales) return undefined
  const tags = Object.keys(locales)
  const lower = tag.toLowerCase()
  const exact = tags.find((k) => k.toLowerCase() === lower)
  if (exact !== undefined) return locales[exact]
  const want = written(tag)
  // the shortest is the most general: 'pt' before 'pt-BR' for someone reading 'pt-PT'
  const near = tags.filter((k) => written(k) === want).sort((a, b) => a.length - b.length || (a < b ? -1 : 1))[0]
  return near === undefined ? undefined : locales[near]
}
