/**
 * A part's name and its settings' text in the viewer's language. For drawing only: what leaves the screen (exports,
 * logs, undo labels, agent tools, the simulation) reads the part's own text, or it would depend on who is looking.
 *
 * Two sources, in this order:
 * - the part's own translations (`locales`, core/parts/partLocales.ts), which a custom part carries with it;
 * - for the app's parts, the locale pack, under `partText.<the English text>`. Keyed by the text and not by the part,
 *   so a label many parts share is translated once, and one a project has reworded finds nothing and shows as written.
 */
import { activeLocale, translationOf } from '../core/i18n'
import { numberLabelUnit } from '../core/packageParams'
import type { ProgramSpec } from '../core/parts/partApi'
import { partDisplayName, partDisplayNames, partTypeName } from '../core/parts/partDisplayName'
import { localeOf } from '../core/parts/partLocales'
import type { PartLocale, PartPackage } from '../core/parts/partPackage'
import { getPackage } from '../core/parts/partRegistry'
import type { ParamSpec, PartInstance, SdkPart } from '../core/types'

/** The ids of the built-in parts' text in a locale pack. `locales/part-text.json` lists the texts. */
export const PART_TEXT_PREFIX = 'partText.'

type Named = Pick<PartPackage, 'id' | 'name' | 'locales' | 'origin'>

const builtIn = (source: string): string | undefined => translationOf(PART_TEXT_PREFIX + source)

// one lookup of the language per package and not per label; the language changes only on a reload, or in a test
const chosen = new WeakMap<object, { tag: string; locale: PartLocale | undefined }>()

function ownLocale(pkg: Pick<PartPackage, 'locales'> | undefined): PartLocale | undefined {
  if (!pkg?.locales) return undefined
  const tag = activeLocale()
  let hit = chosen.get(pkg.locales)
  if (hit?.tag !== tag) chosen.set(pkg.locales, (hit = { tag, locale: localeOf(pkg.locales, tag) }))
  return hit!.locale
}

/** an own-property read: the keys come from a part, and 'constructor' is a legal param name */
const own = <T>(map: Readonly<Record<string, T>> | undefined, key: string): T | undefined => (map && Object.hasOwn(map, key) ? map[key] : undefined)

const isBuiltIn = (pkg: Pick<PartPackage, 'id'>): boolean => pkg.id.startsWith('oip.')

/** The app's text can be on this part: a built-in, a project's version of one, a variant of one, or no package at all
 *  (a building). */
const hasBuiltInText = (pkg: Named | undefined): boolean => !pkg || isBuiltIn(pkg) || pkg.origin?.appPart !== undefined

/** A part definition's name. */
export function packageName(pkg: Named): string {
  // a variant is named by the project, so only a built-in's own name is looked up
  return ownLocale(pkg)?.name ?? (isBuiltIn(pkg) ? builtIn(pkg.name) : undefined) ?? pkg.name
}

/** The name of the package with this id, or undefined when it is not loaded. */
export function packageNameOf(id: string): string | undefined {
  const pkg = getPackage(id)
  return pkg && packageName(pkg)
}

export function packageDescription(pkg: PartPackage): string | undefined {
  return pkg.description === undefined ? undefined : (ownLocale(pkg)?.description ?? pkg.description)
}

/** Does a part definition's name, in either language, or its id contain `q` (lower case)? */
export function packageMatches(pkg: Named, q: string): boolean {
  return [packageName(pkg), pkg.name, pkg.id].some((s) => s.toLowerCase().includes(q))
}

/** The name of a kind of part that has no package, such as a building. */
export function typeLabel(label: string): string {
  return builtIn(label) ?? label
}

/** {@link partTypeName} in the viewer's language. */
export function shownTypeName(part: PartInstance): string {
  const pkg = part.type === 'part' ? getPackage((part as SdkPart).packageId) : undefined
  return pkg ? packageName(pkg) : typeLabel(partTypeName(part))
}

/** {@link partDisplayName} in the viewer's language: a name the user gave is shown as given. */
export function shownPartName(part: PartInstance, parts: readonly PartInstance[]): string {
  return partDisplayName(part, parts, shownTypeName)
}

/** {@link partDisplayNames} in the viewer's language. */
export function shownPartNames(parts: readonly PartInstance[]): Map<string, string> {
  return partDisplayNames(parts, shownTypeName)
}

/** Any other text of a part: a section's name, a column heading. */
export function partText(pkg: Named | undefined, source: string): string {
  return own(ownLocale(pkg)?.text, source) ?? (hasBuiltInText(pkg) ? builtIn(source) : undefined) ?? source
}

/** The package a part's settings come from. */
export function packageOfPart(part: PartInstance): PartPackage | undefined {
  return part.type === 'part' ? getPackage((part as SdkPart).packageId) : undefined
}

function shownProgram(pkg: Named | undefined, program: ProgramSpec): ProgramSpec {
  const text = (s: string): string => partText(pkg, s)
  return {
    ...program,
    ops: program.ops.map((op) => ({
      ...op,
      label: text(op.label),
      ...(op.desc !== undefined ? { desc: text(op.desc) } : {}),
      ...(op.args
        ? {
            args: op.args.map((a) => ({
              ...a,
              ...(a.label !== undefined ? { label: text(a.label) } : {}),
              ...(a.kind === 'choice' ? { options: a.options.map((o) => ({ ...o, label: text(o.label) })) } : {}),
            })),
          }
        : {}),
    })),
  }
}

/**
 * A setting with its label, hover text, options and headings in the viewer's language. Everything else, the section
 * path included, is the setting's own: a section is folded and found by its path, so its heading is translated where
 * it is drawn ({@link partText}).
 */
export function shownSpec<S extends ParamSpec>(spec: S, pkg: Named | undefined): S {
  const mine = own(ownLocale(pkg)?.params, spec.key)
  const text = (s: string): string => partText(pkg, s)
  const out: ParamSpec = { ...spec }
  out.label = mine?.label ?? text(spec.label)
  // the field shows the unit after the number, so a translation that kept it in the label drops it, as the label did
  if (out.kind === 'number' && mine?.label !== undefined) out.label = numberLabelUnit(mine.label, out.unit).label
  if (spec.desc !== undefined) out.desc = mine?.desc ?? text(spec.desc)
  if (out.kind === 'enum') out.options = out.options.map((o) => ({ ...o, label: own(mine?.options, o.value) ?? text(o.label) }))
  if (out.kind === 'tagRef' && out.values) out.values = out.values.map((v) => ({ ...v, label: text(v.label) }))
  if (out.kind === 'numberList') {
    if (out.cellLabels) out.cellLabels = out.cellLabels.map(text)
    if (out.program) out.program = shownProgram(pkg, out.program)
  }
  return out as S
}

/** A param's label from the package itself, for a line that names the param by its key. */
export function shownParamLabel(pkg: PartPackage, key: string): string {
  const label = own(pkg.params, key)?.label
  return label === undefined ? key : (own(ownLocale(pkg)?.params, key)?.label ?? partText(pkg, label))
}

/** The text a setting's row shows, for the Inspector's filter. */
export function shownFieldText(spec: ParamSpec, pkg: Named | undefined): string[] {
  return [shownSpec(spec, pkg).label, ...(spec.group?.split('/').map((name) => partText(pkg, name)) ?? [])]
}
