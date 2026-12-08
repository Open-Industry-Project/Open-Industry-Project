// How a tutorial step's text is read: which of its paragraphs are program text and which are lists.

/** a line of Structured Text ends a statement, opens a block, labels a case, opens or closes a declaration block, or
 *  is a comment */
const CODE_LINE = /(;|\b(THEN|OF|DO|ELSE|REPEAT)|^\s*(VAR\w*|END_\w+)|^\s*[\w.,]+:|^\s*(\/\/.*|\(\*.*\*\)))\s*$/i

/**
 * Is this paragraph of a step's text Structured Text, to be shown as code? Every line of it has to read as code. A
 * sentence that only quotes a statement ("add this above the line Run := TRUE; then press Continue.") stays a sentence.
 */
const NUMBERED = /^\s*(\d+)[.)]\s+(.*)$/
const BULLET = /^\s*[-*]\s+(.*)$/

/**
 * Is this paragraph a list? Every line of it has to be an item: "1. " and so on for a numbered list, "- " for a
 * bulleted one. A numbered list starts at its first item's number.
 */
export function listOf(para: string): { start: number | null; items: string[] } | null {
  const lines = para.split('\n').filter((l) => l.trim() !== '')
  if (lines.length === 0) return null
  const numbered = lines.map((l) => NUMBERED.exec(l))
  if (numbered.every((m) => m !== null)) return { start: Number(numbered[0]![1]), items: numbered.map((m) => m![2]!) }
  const bullets = lines.map((l) => BULLET.exec(l))
  if (bullets.every((m) => m !== null)) return { start: null, items: bullets.map((m) => m![1]!) }
  return null
}

export function isCodeParagraph(para: string): boolean {
  const lines = para.split('\n').filter((l) => l.trim() !== '')
  return lines.length > 0 && lines.every((l) => CODE_LINE.test(l))
}
