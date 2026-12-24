/// <reference types="node" />
// The built-in parts' names and settings that a locale pack translates (editor/partText.ts), each text once and
// sorted. build-parts writes it to src/editor/locales/part-text.json. Hover texts are not in it: they are ten times
// the rest, and stay in English.

import { packageParamSpecs } from '../core/packageParams'
import { PART_DEFS, type ParamSpec } from '../core/types'
import { shippedParts } from './shippedParts.node'

/** A text with a word in it. 'J1 °', 'x m' and '1200 x 800 mm' read the same in every language. */
const hasWord = (s: string): boolean => /[A-Za-z]{3,}/.test(s)

export function builtInPartText(): string[] {
  const out = new Set<string>()
  const add = (s: string | undefined): void => {
    if (s !== undefined && hasWord(s)) out.add(s)
  }
  const addSpecs = (specs: readonly ParamSpec[]): void => {
    for (const s of specs) {
      if (s.hidden) continue
      add(s.label)
      s.group?.split('/').forEach(add)
      if (s.kind === 'enum') for (const o of s.options) add(o.label)
      if (s.kind === 'tagRef') for (const v of s.values ?? []) add(v.label)
      if (s.kind !== 'numberList') continue
      s.cellLabels?.forEach(add)
      for (const op of s.program?.ops ?? []) {
        add(op.label)
        for (const a of op.args ?? []) {
          add(a.label)
          if (a.kind === 'choice') for (const o of a.options) add(o.label)
        }
      }
    }
  }
  for (const def of Object.values(PART_DEFS)) {
    add(def.label)
    addSpecs(def.params)
  }
  for (const pkg of shippedParts()) {
    add(pkg.name)
    addSpecs(packageParamSpecs(pkg))
  }
  return [...out].sort()
}
