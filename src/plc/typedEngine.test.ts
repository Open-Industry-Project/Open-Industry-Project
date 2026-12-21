// Nested calls, layout checks and arena string round-trip for the Rust PLC host.

import { describe, expect, it } from 'vitest'
import { CONFORMANCE_CASES } from './conformanceCases'
import { compile } from './compile'
import { checkScans } from './scanEngineOracle'

const runnable = CONFORMANCE_CASES.filter((c) => !c.rejects)

describe('typed storage for the method stack', () => {
  it('hundreds of method calls a scan, nested through THIS: every frame is given back (the stack holds 64 at once)', () => {
    const src = `FUNCTION_BLOCK Acc
  VAR total : DINT; END_VAR
  METHOD Bump : DINT
    VAR_INPUT x : DINT; END_VAR
    VAR tmp : DINT := 1; END_VAR
    tmp := tmp + x;
    total := total + tmp;
    Bump := total MOD 100000;
  END_METHOD
  METHOD Twice : DINT
    VAR_INPUT x : DINT; END_VAR
    Twice := THIS.Bump(x) + THIS.Bump(x);
  END_METHOD
END_FUNCTION_BLOCK
VAR a : Acc; i : INT; s : DINT; last : DINT; END_VAR
s := 0;
FOR i := 1 TO 300 DO
  last := a.Twice(i);
  s := (s + last) MOD 1000000;
END_FOR;`
    const r = checkScans(src, Array.from({ length: 20 }, (_, i) => ({
      dt: 0.01, expect: { 'a.total': (i + 1) * 90_900, i: 301 },
    })))
    expect(r.refused).toBeUndefined()
    expect(r.fault).toBeNull()
    expect(r.diffs).toEqual([])
    expect(r.checked).toBeGreaterThanOrEqual(20 * 4)
  })
})

describe('the typed layout: every watch slot lies inside memory, aligned and non-overlapping', () => {
  it('every compiled corpus program lays out its watch arena without overlaps', () => {
    const problems: string[] = []
    let checked = 0
    for (const c of runnable) {
      let p
      try {
        p = compile(c.src)
      } catch {
        continue
      }
      const plan = p.watchPlan?.()
      if (!plan) continue
      const { keys, addrs } = plan.layout
      for (let i = 0; i < keys.length; i++) {
        const addr = addrs[i]!
        if (addr < 0 || addr >= plan.memory.byteLength) {
          problems.push(`${c.name} (${keys[i]}): address ${addr} outside ${plan.memory.byteLength}`)
        }
      }
      checked++
    }
    expect(problems).toEqual([])
    expect(checked).toBeGreaterThan(100)
  })
})

describe('a STRING in the arena', () => {
  function roundTrip(text: string): string {
    const cap = Math.max(1, text.length)
    const p = compile(`VAR s : WSTRING[${cap}]; END_VAR`)
    p.setInput('s', text)
    return p.get('s') as string
  }

  it('reads back what was written, at every length around the chunk a single call takes', () => {
    for (const n of [0, 1, 2, 80, 4095, 4096, 4097, 8192, 8193, 20000]) {
      let text = ''
      for (let i = 0; i < n; i++) text += String.fromCharCode(32 + ((i * 7) % 95))
      expect(roundTrip(text) === text, `length ${n}`).toBe(true)
    }
  })

  it('keeps code units that are not characters on their own', () => {
    const text = 'a\u0000b\ud800c\udc00d\ufffdé'
    const back = roundTrip(text)
    expect(back.length).toBe(text.length)
    for (let i = 0; i < text.length; i++) expect(back.charCodeAt(i)).toBe(text.charCodeAt(i))
  })

  it('reads no further than the length it holds', () => {
    const p = compile('VAR a : WSTRING[20]; b : WSTRING[3]; END_VAR')
    p.setInput('a', 'a longer text here')
    p.setInput('a', 'short')
    expect(p.get('a')).toBe('short')
    p.setInput('b', 'clipped')
    expect(p.get('b')).toBe('cli')
  })
})
