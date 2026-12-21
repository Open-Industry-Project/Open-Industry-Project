import { expect, it } from 'vitest'
import { compile } from './compile'
import { FAULT } from './faults'

const bump = `FUNCTION Inc : DINT
  VAR_IN_OUT v : DINT; END_VAR v := v + 1; Inc := v;
END_FUNCTION`

it('reads earlier operands before later mutable calls even through nested arguments', () => {
  for (const hi of [3, 65536]) {
    const p = compile(`TYPE Cell : STRUCT Count : DINT; END_STRUCT; END_TYPE
      ${bump}
      FUNCTION Sum : DINT VAR_INPUT x, y : DINT; END_VAR Sum := x + y; END_FUNCTION
      PROGRAM Main
      VAR a : ARRAY[0..${hi}] OF Cell; i, x, y, z : DINT; END_VAR
      i := ${hi}; a[i].Count := 2;
      x := a[i].Count + Inc(a[${hi}].Count);
      y := Sum(a[i].Count, Inc(a[${hi}].Count));
      z := a[${hi}].Count + Inc(a[${hi}].Count);
      END_PROGRAM`)
    p.scan(0.01)
    expect(['x', 'y', 'z'].map(k => p.get(k))).toEqual([5, 7, 9])
  }
})

it('checks and evaluates each index once for bit reads and mutable function arguments', () => {
  for (const hi of [3, 65536]) {
    const p = compile(`TYPE Drive : STRUCT Ready : BOOL; Count : DINT; END_STRUCT; END_TYPE
      TYPE Cell : STRUCT Motor : Drive; END_STRUCT; END_TYPE
      VAR_GLOBAL Calls : DINT; END_VAR
      FUNCTION Pick : DINT
        VAR_INPUT idx : DINT; END_VAR VAR_EXTERNAL Calls : DINT; END_VAR
        Calls := Calls + 1; Pick := idx;
      END_FUNCTION
      FUNCTION Advance : DINT
        VAR_IN_OUT value, pos : DINT; END_VAR
        pos := -1; value := value + 1; Advance := value;
      END_FUNCTION
      PROGRAM Main
        VAR a : ARRAY[-1..${hi}] OF Cell; i,j,r : DINT; flag : BOOL; END_VAR
        flag := a[Pick(i)].Motor.Count.1;
        r := Advance(a[Pick(j)].Motor.Count, j);
      END_PROGRAM`)
    const high = `a[${hi}].Motor.Count`
    const low = 'a[-1].Motor.Count'
    const scan = (i: number, j: number) => {
      p.restart!()
      p.setInput(high, 2)
      p.setInput('i', i)
      p.setInput('j', j)
      p.scan(0.01)
    }
    scan(hi, hi)
    expect(['flag', 'r', 'j', high, low, 'Calls'].map(k => p.get(k))).toEqual([true, 3, -1, 3, 0, 2])
    for (const [i, j, calls] of [[hi + 1, hi, 1], [hi, -2, 2]] as const) {
      expect(() => scan(i, j)).toThrow(expect.objectContaining({ fault: FAULT.SUBSCRIPT }))
      expect([high, low, 'Calls'].map(k => p.get(k))).toEqual([2, 0, calls])
    }
  }
})

it('preserves numeric aliases through calls and recomputes the addresses next time', () => {
  for (const hi of [3, 65536]) {
    const p = compile(`TYPE Cell : STRUCT Ready : BOOL; Count : DINT; END_STRUCT; END_TYPE
      FUNCTION Pair : DINT
        VAR_IN_OUT x,y : DINT; END_VAR
        x := x + 1; y := y + 2; Pair := x;
      END_FUNCTION
      FUNCTION Forward : DINT
        VAR_IN_OUT a,b : DINT; END_VAR
        Forward := Pair(a,b);
      END_FUNCTION
      PROGRAM Main
        VAR bank : ARRAY[-1..${hi}] OF Cell; i, j, both, mixed, literal : DINT; END_VAR
        both := Forward(bank[i].Count, bank[j].Count);
        mixed := Pair(bank[${hi}].Count, bank[i].Count);
        literal := Pair(bank[${hi}].Count, bank[${hi}].Count);
      END_PROGRAM`)
    const high = `bank[${hi}].Count`
    p.setInput(high, 2)
    p.setInput('i', hi)
    p.setInput('j', hi)
    const values = () => ['both', 'mixed', 'literal', high, 'bank[-1].Count'].map(k => p.get(k))
    p.scan(0.01)
    expect(values()).toEqual([5, 8, 11, 11, 0])
    p.setInput('j', -1)
    p.scan(0.01)
    expect(values()).toEqual([12, 15, 18, 18, 2])
  }
})

it('sees a held numeric argument immediately through a named, literal or computed pin', () => {
  for (const hi of [3, 65536]) {
    const p = compile(`${bump}
      PROGRAM Main
        VAR a : ARRAY[-1..${hi}] OF DINT; i, n, named, literal, indexed : DINT; END_VAR
        named := Inc(n);
        literal := Inc(a[${hi}]);
        indexed := Inc(a[i]);
      END_PROGRAM`)
    const high = `a[${hi}]`
    p.setInput('i', hi)
    const scan = () => {
      p.applyHeld!()
      p.scan(0.01)
      return ['named', 'literal', 'indexed', 'n', high].map(k => p.get(k))
    }
    expect(p.hold!({ n: 10, [high]: 20 }).size).toBe(2)
    expect(scan()).toEqual([10, 20, 20, 10, 20])
    p.hold!({})
    expect(scan()).toEqual([11, 21, 22, 11, 22])
  }
})

it('applies a byte displacement to the referenced word and preserves adjacent bytes', () => {
  for (const hi of [3, 65536]) {
    const p = compile(`FUNCTION ReplaceHigh : BYTE
        VAR_IN_OUT n : LWORD; END_VAR
        ReplaceHigh := n.%B7;
        n.%B7 := BYTE#127;
      END_FUNCTION
      PROGRAM Main
        VAR a : ARRAY[-1..${hi}] OF LWORD; i : DINT; old : BYTE; top : WORD; END_VAR
        i := ${hi}; a[i] := LWORD#16#0102030405060708;
        old := ReplaceHigh(a[i]);
        top := a[i].%W3;
      END_PROGRAM`)
    p.scan(0.01)
    expect([p.get('old'), p.get('top'), p.get(`a[${hi}]`), p.get('a[-1]')])
      .toEqual([1, 0x7f02, 0x7f02030405060708n.toString(), 0])
  }
})

it('preserves the selected address for irregular rows and forwarded array elements', () => {
  const p = compile(`TYPE RowData : STRUCT id : STRING[8]; count : DINT := 2; END_STRUCT; END_TYPE
    VAR_GLOBAL Calls : DINT; END_VAR
    FUNCTION Pick : DINT
      VAR_INPUT idx : DINT; END_VAR VAR_EXTERNAL Calls : DINT; END_VAR
      Calls := Calls + 1; Pick := idx;
    END_FUNCTION
    FUNCTION Pair : DINT
      VAR_IN_OUT x,y : DINT; END_VAR
      x := x + 1; y := y + 2; Pair := x;
    END_FUNCTION
    FUNCTION Forward : DINT
      VAR_IN_OUT data : ARRAY[-1..1] OF DINT; END_VAR
      VAR_INPUT i, j : DINT; END_VAR
      Forward := Pair(data[i], data[j]);
    END_FUNCTION
    PROGRAM Main
      VAR rows : ARRAY[-1..1] OF RowData; nums : ARRAY[-1..1] OF DINT;
        grid : ARRAY[-1..1, -1..1] OF DINT; i, j, row, cell, result : DINT; END_VAR
      row := Pair(rows[Pick(i)].count, rows[Pick(j)].count);
      cell := Pair(grid[i,0], grid[j,0]);
      result := Forward(nums, i, j);
    END_PROGRAM`)
  p.setInput('i', -1)
  p.setInput('j', -1)
  p.scan(0.01)
  expect(['row', 'rows[-1].count', 'rows[0].count', 'cell', 'grid[-1,0]', 'result', 'nums[-1]'].map(k => p.get(k)))
    .toEqual([5, 5, 2, 3, 3, 3, 3])
  expect(p.get('Calls')).toBe(2)
  p.setInput('j', 2)
  expect(() => p.scan(0.01)).toThrow(expect.objectContaining({ fault: FAULT.SUBSCRIPT }))
  expect(p.get('rows[-1].count')).toBe(5)
  expect(p.get('Calls')).toBe(4)
})
