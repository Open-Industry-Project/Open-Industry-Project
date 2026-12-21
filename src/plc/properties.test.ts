import { describe, expect, it } from 'vitest'
import { compile } from './compile'

const source = `INTERFACE IReading
  PROPERTY_GET Reading : INT END_PROPERTY
  PROPERTY_SET Reading : INT END_PROPERTY
END_INTERFACE
CLASS Gauge IMPLEMENTS IReading
  VAR PRIVATE raw : INT; END_VAR
  PROPERTY_GET PUBLIC Reading : INT
    Reading := raw;
  END_PROPERTY
  PROPERTY_SET PUBLIC Reading : INT
    raw := LIMIT(0, Reading, 100);
  END_PROPERTY
END_CLASS
VAR meter : Gauge; dial : IReading; result : INT; END_VAR
dial := meter;
dial.Reading := 105;
result := meter.Reading;`

describe('typed property declarations', () => {
  it('uses the same instance through an interface and a class', () => {
    const p = compile(source + '\nresult := dial.Reading + result;')
    p.scan(0.01)
    expect(p.get('result')).toBe(200)
  })

  it('dispatches a derived getter and uses the inherited setter on an indexed instance', () => {
    const p = compile(`FUNCTION_BLOCK Meter
VAR PRIVATE value : DINT; END_VAR
PROPERTY_GET PUBLIC Reading : DINT
  Reading := value;
END_PROPERTY
PROPERTY_SET PUBLIC Reading : DINT
  value := Reading;
END_PROPERTY
METHOD PUBLIC AddOne
  Reading := THIS.Reading + 1;
END_METHOD
END_FUNCTION_BLOCK
FUNCTION_BLOCK Offset EXTENDS Meter
PROPERTY_GET PUBLIC OVERRIDE Reading : DINT
  Reading := SUPER^.Reading + 2;
END_PROPERTY
END_FUNCTION_BLOCK
VAR meters : ARRAY[1..2] OF Offset; i : INT := 2; a,b : DINT; END_VAR
meters[i].Reading := 10;
meters[i].AddOne();
a := meters[1].Reading;
b := meters[i].Reading;`)
    p.scan(0.01)
    expect([p.get('a'), p.get('b')]).toEqual([2, 15])
  })

  it('keeps an accessor local temporary separate from the stored value', () => {
    const p = compile(`FUNCTION_BLOCK Buffer
VAR stored : STRING[4]; END_VAR
PROPERTY_SET PUBLIC Label : STRING[4]
  stored := Label;
END_PROPERTY
PROPERTY_GET PUBLIC Label : STRING[4]
  VAR scratch : STRING[4]; END_VAR
  scratch := stored;
  Label := scratch;
END_PROPERTY
END_FUNCTION_BLOCK
VAR box : Buffer; got : STRING; END_VAR
box.Label := 'abcde';
got := box.Label;`)
    p.scan(0.01)
    expect(p.get('got')).toBe('abcd')
  })
})

const get = 'PROPERTY_GET PUBLIC Reading : INT Reading := 2; END_PROPERTY'
const set = 'PROPERTY_SET PUBLIC Reading : INT raw := Reading; END_PROPERTY'
const program = (members: string, body: string) => `FUNCTION_BLOCK Gauge
VAR raw : INT; END_VAR
${members}
END_FUNCTION_BLOCK
VAR meter : Gauge; n : INT; ptr : REF_TO INT; END_VAR
${body}`

it('protects a private backing field outside a block', () => {
  expect(() => compile(program(get, 'n := meter.raw;').replace('VAR raw', 'VAR PRIVATE raw'))).toThrow(/PRIVATE/)
})

it.each([
  [get, 'meter.Reading := 3;', /read-only/],
  [set, 'n := meter.Reading;', /write-only/],
  [get.replace('PUBLIC', ''), 'n := meter.Reading;', /PROTECTED/],
  [set.replace('PUBLIC', 'PRIVATE'), 'meter.Reading := 3;', /PRIVATE/],
  [get + ' ' + set.replace('INT', 'DINT'), '', /same type/],
  [get + ' ' + get, '', /twice/],
  [get + ' METHOD Reading END_METHOD', '', /shares its name/],
  [get, 'ptr := REF(meter.Reading);', /no address/],
  [get, 'n := meter.Reading();', /no method/],
  [get.replace(' : INT', ''), '', /needs a type/],
  [set, 'meter.Reading := TRUE;', /BOOL/],
] as const)('rejects invalid property use %#', (members, body, error) => {
  expect(() => compile(program(members, body))).toThrow(error)
})
