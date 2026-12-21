// Facts about a program text that dialogs and overlays read on every keystroke, worked out once per text.

import { controllerCompiler } from './controllerCompiler'
import { cachedSourceReader } from './sourceCache'

export interface SourceWords {
  /** every identifier the text spells, folded to IEC's case-insensitive key (program.ts `identKey`) */
  readonly idents: ReadonlySet<string>
  /** ...and every keyword beside them: a name a TYPE may not take either */
  readonly words: ReadonlySet<string>
}

/** The words `source` spells, or null when it does not tokenize (an unterminated comment or text literal). */
export const sourceWords = cachedSourceReader<SourceWords | null>(source => {
  return controllerCompiler()?.sourceWords(source) ?? null
})

/** Every value reference (`var` or `inst.member`, skipping `Enum#Member`) for live value overlays. */
export function valueRefs(source: string): { name: string; from: number; to: number }[] {
  return controllerCompiler()?.valueRefs(source) ?? []
}
