// Hand-verified tests for IEC features outside MATIEC and STruC++ coverage.
// Runs against the Rust PLC compiler through compile.

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { memoryTable } from '../core/watchTable'
import { compile } from './compile'
import { installCompiler } from './rustCompiler'
import { wasmCompiler } from './rustCompilerWasm'
import { sourceImage, sourceIssues } from './sourceProgram'

let restore: (() => void) | undefined

beforeAll(() => {
  restore = installCompiler(wasmCompiler())
})

afterAll(() => {
  restore?.()
})

function buildRust(src: string) {
  expect(sourceImage(src)).toBeDefined()
  return compile(src)
}

describe('Rust PLC compiler blind-spot semantics and arena isolation', () => {
  it('dispatches EXTENDS, OVERRIDE, SUPER^ and INTERFACE variables without clobbering sibling fields', () => {
    const src = `
      INTERFACE IDrive
        METHOD Compute : DINT
          VAR_INPUT x : DINT; END_VAR
        END_METHOD
      END_INTERFACE

      FUNCTION_BLOCK ABSTRACT BaseDrive IMPLEMENTS IDrive
        VAR
          bias : DINT := 10;
          guard : DINT := 777;
        END_VAR
        METHOD PUBLIC ABSTRACT Compute : DINT
          VAR_INPUT x : DINT; END_VAR
        END_METHOD
        METHOD PUBLIC BaseOffset : DINT
          BaseOffset := bias;
        END_METHOD
      END_FUNCTION_BLOCK

      FUNCTION_BLOCK FastDrive EXTENDS BaseDrive
        VAR
          scale : DINT := 3;
        END_VAR
        METHOD PUBLIC OVERRIDE Compute : DINT
          VAR_INPUT x : DINT; END_VAR
          Compute := x * scale + SUPER^.BaseOffset();
        END_METHOD
      END_FUNCTION_BLOCK

      FUNCTION_BLOCK SlowDrive EXTENDS BaseDrive
        METHOD PUBLIC OVERRIDE Compute : DINT
          VAR_INPUT x : DINT; END_VAR
          Compute := x + SUPER^.BaseOffset();
        END_METHOD
      END_FUNCTION_BLOCK

      VAR
        fast : FastDrive;
        slow : SlowDrive;
        drv : IDrive;
        canaryBefore : LINT := 1122334455667788;
        r1 : DINT;
        r2 : DINT;
        canaryAfter : LINT := -9988776655443322;
      END_VAR
      drv := fast;
      r1 := drv.Compute(x := 5);
      drv := slow;
      r2 := drv.Compute(x := 5);
    `
    const p = buildRust(src)
    p.scan(0.01)
    expect(p.memory.r1).toBe(25)
    expect(p.memory.r2).toBe(15)
    expect(p.memory.canaryBefore).toBe(1122334455667788)
    expect(p.memory.canaryAfter).toBe('-9988776655443322')
    expect(p.deepMemory['fast.guard']).toBe(777)
    expect(p.deepMemory['slow.guard']).toBe(777)
  })

  it('aliases scalars and array elements via REF_TO and faults on NULL dereference', () => {
    const src = `
      VAR_INPUT triggerNull : BOOL; END_VAR
      VAR
        a : DINT := 10;
        arr : ARRAY[1..3] OF DINT := [100, 200, 300];
        r : REF_TO DINT;
        wasNull : BOOL;
        outA : DINT;
        outElem : DINT;
        canary : DINT := 424242;
      END_VAR
      wasNull := (r = NULL);
      r := REF(a);
      r^ := r^ + 5;
      outA := a;
      r := REF(arr[2]);
      r^ := r^ + 7;
      outElem := arr[2];
      IF triggerNull THEN
        r := NULL;
        outA := r^;
      END_IF;
    `
    const p = buildRust(src)
    p.scan(0.01)
    expect(p.memory.wasNull).toBe(true)
    expect(p.memory.outA).toBe(15)
    expect(p.memory.outElem).toBe(207)
    expect(p.memory.canary).toBe(424242)

    p.setInput('triggerNull', true)
    expect(() => p.scan(0.01)).toThrow()
    expect(p.memory.canary).toBe(424242)
  })

  it('truncates sized STRING[n] and WSTRING[n] without overwriting adjacent arena fields', () => {
    const src = `
      VAR
        c0 : LINT := 1234567890123;
        s : STRING[3];
        c1 : DINT := 305419896;
        w : WSTRING[4];
        c2 : LINT := -9876543210987;
        sLen : INT;
        wLen : INT;
        sMid : STRING[10];
      END_VAR
      s := 'ABCDEFGH';
      w := "123456789";
      sLen := LEN(s);
      wLen := LEN(w);
      sMid := CONCAT(s, 'Z');
    `
    const p = buildRust(src)
    p.scan(0.01)
    expect(p.memory.s).toBe('ABC')
    expect(p.memory.w).toBe('1234')
    expect(p.memory.sLen).toBe(3)
    expect(p.memory.wLen).toBe(4)
    expect(p.memory.sMid).toBe('ABCZ')
    expect(p.memory.c0).toBe(1234567890123)
    expect(p.memory.c1).toBe(305419896)
    expect(p.memory.c2).toBe(-9876543210987)
  })

  it('modifies only the targeted bit in partial bit access (.%Xn)', () => {
    const src = `
      VAR
        before : BYTE := 16#AA;
        flags : BYTE := 16#00;
        after : BYTE := 16#55;
      END_VAR
      flags.%X0 := TRUE;
      flags.%X3 := TRUE;
      flags.%X7 := TRUE;
      flags.%X3 := FALSE;
    `
    const p = buildRust(src)
    p.scan(0.01)
    expect(p.memory.flags).toBe(0x81)
    expect(p.memory.before).toBe(0xaa)
    expect(p.memory.after).toBe(0x55)
  })

  it('faults on integer divide-by-zero, array out-of-bounds, and subrange violation', () => {
    const divZero = buildRust(`
      VAR_INPUT d : DINT; END_VAR
      VAR q : DINT; END_VAR
      q := 100 / d;
    `)
    divZero.setInput('d', 4)
    divZero.scan(0.01)
    expect(divZero.memory.q).toBe(25)
    divZero.setInput('d', 0)
    expect(() => divZero.scan(0.01)).toThrow()

    const oob = buildRust(`
      VAR_INPUT idx : INT; END_VAR
      VAR arr : ARRAY[1..3] OF INT := [10, 20, 30]; v : INT; END_VAR
      v := arr[idx];
    `)
    oob.setInput('idx', 2)
    oob.scan(0.01)
    expect(oob.memory.v).toBe(20)
    oob.setInput('idx', 4)
    expect(() => oob.scan(0.01)).toThrow()

    const sub = buildRust(`
      TYPE Percent : INT (0..100); END_TYPE
      VAR_INPUT raw : INT; END_VAR
      VAR pct : Percent; END_VAR
      pct := raw;
    `)
    sub.setInput('raw', 50)
    sub.scan(0.01)
    expect(sub.memory.pct).toBe(50)
    sub.setInput('raw', 101)
    expect(() => sub.scan(0.01)).toThrow()
  })

  it('holds and releases forced values without affecting sibling variables', () => {
    const src = `
      VAR
        count : DINT := 0;
        doubled : DINT := 0;
        sibling : DINT := 99;
      END_VAR
      count := count + 1;
      doubled := count * 2;
    `
    const p = buildRust(src)
    p.scan(0.01)
    expect(p.memory.count).toBe(1)
    expect(p.memory.doubled).toBe(2)
    expect(p.memory.sibling).toBe(99)

    const held = p.hold?.({ count: 10 })
    expect(held?.size).toBe(1)
    p.applyHeld?.()
    p.scan(0.01)
    expect(p.memory.count).toBe(10)
    expect(p.memory.doubled).toBe(20)
    expect(p.memory.sibling).toBe(99)

    p.hold?.({})
    p.applyHeld?.()
    p.scan(0.01)
    expect(p.memory.count).toBe(11)
    expect(p.memory.doubled).toBe(22)
    expect(p.memory.sibling).toBe(99)
  })

  it('watches, pokes, and forces flattened arrays inside function blocks', () => {
    const src = `
      FUNCTION_BLOCK Inner
        VAR_INPUT a : INT; END_VAR
        VAR list : ARRAY[1..3] OF INT; long : ARRAY[0..599] OF INT; END_VAR
        long[599] := a;
      END_FUNCTION_BLOCK
      PROGRAM Main
        VAR x : Inner; END_VAR
        x(a := 5);
      END_PROGRAM
    `
    const p = buildRust(src)
    p.scan(0.01)
    const plan = p.watchPlan!()!
    const table = memoryTable(plan.layout, plan.memory.slice(0))
    expect(table['x.long[599]']).toBe(5)
    expect(p.poke!('x.list[2]', 9)).toBe(true)
    expect(p.deepMemory['x.list[2]']).toBe(9)
    expect([...p.hold!({ 'x.list[2]': 14 })]).toEqual(['x.list[2]'])
    p.applyHeld!()
    p.scan(0.01)
    expect(p.deepMemory['x.list[2]']).toBe(14)
  })

  it('rejects dangling REF() to function parameters and edge contacts inside a FUNCTION', () => {
    for (const section of ['VAR', 'VAR_INPUT', 'VAR_OUTPUT', 'VAR_IN_OUT']) {
      const src = `FUNCTION Bad : REF_TO INT ${section} n : INT; END_VAR Bad := REF(n); END_FUNCTION`
      expect(sourceImage(src), section).toBeUndefined()
      expect(sourceIssues(src)?.[0]?.message, section).toMatch(/temporary of the function running/)
    }

    const ladderFn = `
      FUNCTION F : BOOL
        VAR_INPUT A : BOOL; END_VAR
        LADDER |P A| (F); END_LADDER
      END_FUNCTION
      VAR x : BOOL; END_VAR
      x := F(TRUE);
    `
    expect(sourceImage(ladderFn)).toBeUndefined()
    expect(sourceIssues(ladderFn)?.[0]?.message).toMatch(/P contact remembers its previous state, and a FUNCTION keeps nothing/)
  })
})
