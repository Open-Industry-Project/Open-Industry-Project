/** Row order is the simulation's order of execution, including after live edits. */
export function nextActive(words: Uint32Array, start: number): number {
  let word = start >>> 5
  let bits = words[word]! & (-1 << (start & 31))
  while (!bits && ++word < words.length) bits = words[word]!
  return bits ? word * 32 + 31 - Math.clz32(bits & -bits) : words.length * 32
}

export function setActive(words: Uint32Array, index: number, active: boolean): void {
  if (active) words[index >>> 5]! |= 1 << (index & 31)
  else words[index >>> 5]! &= ~(1 << (index & 31))
}
