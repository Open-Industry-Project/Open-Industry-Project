import { afterEach, describe, expect, it } from 'vitest'
import { jsonEndsEarly, jsonEndsEarlyMessage } from '../jsonArgs'
import { createSdkPart } from '../scene/scene'
import { PACKAGE_FORMAT, type PartPackage } from './partPackage'
import { formatParamArgs, parseParamArgs, withParamArgs } from './partParamArgs'
import { clearPackages, registerPackage } from './partRegistry'

describe('parseParamArgs', () => {
  it('reads a value as JSON when it parses and as text otherwise', () => {
    expect(parseParamArgs('width=0.8,on=true,runTag=Belt1Run')).toEqual({ width: 0.8, on: true, runTag: 'Belt1Run' })
  })

  it('continues a bare string value over its commas', () => {
    expect(parseParamArgs('boxColors=#e33,#3e3,width=1')).toEqual({ boxColors: '#e33,#3e3', width: 1 })
  })

  it('reads a list that begins with true, false or a number as one string, as written', () => {
    expect(parseParamArgs('mixAttribute=metal,mixValues=false,false,true')).toEqual({ mixAttribute: 'metal', mixValues: 'false,false,true' })
    expect(parseParamArgs('mixValues=1,2.0,2,ok,width=3')).toEqual({ mixValues: '1,2.0,2,ok', width: 3 })
  })

  it('keeps a lone number or boolean as its value', () => {
    expect(parseParamArgs('count=3,trailer=false')).toEqual({ count: 3, trailer: false })
  })

  it('refuses a piece with no key before any value', () => {
    expect(() => parseParamArgs('oops,width=1')).toThrow('"oops" is not key=value')
  })

  it('refuses a list of quoted entries and shows the form that parses', () => {
    expect(() => parseParamArgs('boxColors="#e33","#3e3"')).toThrow("boxColors=#e33,#3e3")
  })

  it('refuses a backslash before a comma and shows the form that parses', () => {
    expect(() => parseParamArgs('mixAttribute=metal\\, code,count=2')).toThrow('needs no backslash')
    expect(() => parseParamArgs('mixAttribute=metal\\, code,count=2')).toThrow("'mixAttribute=metal,code,count=2'")
    expect(parseParamArgs('label="a\\\\, b"')).toEqual({ label: 'a\\, b' })
    expect(parseParamArgs('file=C:\\parts\\a.glb')).toEqual({ file: 'C:\\parts\\a.glb' })
  })

  it('reads back what formatParamArgs writes', () => {
    const args = { mixValues: 'false,false,true', boxColors: '#e33,#3e3', width: 1, name: 'true' }
    expect(parseParamArgs(formatParamArgs(args))).toEqual(args)
  })
})

describe('withParamArgs: a line break that lost its quotes', () => {
  const NAMED: PartPackage = {
    format: PACKAGE_FORMAT,
    id: 't.named',
    name: 't.named',
    params: { names: { type: 'string', default: 'Home', hidden: true } },
    behavior: 'definePart({step(){}})',
    geometry: { kind: 'rig', links: [{ name: 'base', shape: { kind: 'box', size: [1, 0.1, 1] }, offset: [0, 0.05, 0] }], joints: [], bounds: { length: 1, width: 1, top: 0.1, bottom: 0 } },
  }
  afterEach(() => clearPackages())

  it('warns when a text value holds \\n as two characters, which a shell that strips quotes leaves', () => {
    registerPackage(NAMED)
    const given = (text: string) => {
      const warnings: string[] = []
      const part = withParamArgs(createSdkPart(NAMED, 'n', [0, 0, 0]), parseParamArgs(text), warnings)
      return { names: part.params.names, warnings }
    }
    // what Windows PowerShell 5.1 hands a native command for 'names="Home\nPick"'
    const stripped = given('names=Home\\nPick')
    expect(stripped.names).toBe('Home\\nPick')
    expect(stripped.warnings.join(' ')).toMatch(/names holds "\\n" as two characters, not a line break.*--params-file/)
    // quoted as JSON, or read from a file with real line breaks: a line break, no warning
    expect(given('names="Home\\nPick"')).toEqual({ names: 'Home\nPick', warnings: [] })
    expect(given('names=Home\nPick')).toEqual({ names: 'Home\nPick', warnings: [] })
  })
})

describe('JSON a shell cut at a line break', () => {
  it('tells the first line of a JSON value from a complete one and from a malformed one', () => {
    // what cmd.exe hands on of `--links '[\n  {"name": "a",\n ...]'`
    expect(jsonEndsEarly('[')).toBe(true)
    expect(jsonEndsEarly('[{"name":"COL_Body_64",')).toBe(true)
    expect(jsonEndsEarly('{"position":[0,0.2')).toBe(true)
    expect(jsonEndsEarly('"an unclosed string')).toBe(true)
    expect(jsonEndsEarly('[{"name":"a\\"]"')).toBe(true) // an escaped quote leaves the string open
    expect(jsonEndsEarly('[{"name":"a"}]')).toBe(false)
    expect(jsonEndsEarly('[{"name":"a"}')).toBe(true)
    expect(jsonEndsEarly('[{"name":"a"]]')).toBe(false) // a bracket that matches nothing is another mistake
    expect(jsonEndsEarly('[1] [')).toBe(false) // closed, then something else
    expect(jsonEndsEarly('name=a')).toBe(false)
    expect(jsonEndsEarly('')).toBe(false)
  })

  it('says to pass the JSON from a file, and shows what arrived', () => {
    const m = jsonEndsEarlyMessage('--links', '[', '--links @<file>')
    expect(m).toContain('--links ends before its JSON does')
    expect(m).toContain('"["')
    expect(m).toContain('--links @<file>')
    expect(jsonEndsEarlyMessage('--sub-pose a', '{')).not.toContain('in a file')
  })

  it('reaches --params in both of its forms', () => {
    expect(() => parseParamArgs('{"width": 0.8,')).toThrow(/ends before its JSON does.*--params-file <file>/)
    expect(() => parseParamArgs('speed=1,waypoints=[[0,0,0],')).toThrow(/the value of waypoints ends before its JSON does/)
    expect(() => parseParamArgs('x=[1', '--defaults-file <file>')).toThrow(/--defaults-file <file>/)
    expect(() => parseParamArgs('{"width": 0.8,', null)).toThrow(/on one line$/)
    // complete text reads as before
    expect(parseParamArgs('{"width":0.8}')).toEqual({ width: 0.8 })
    expect(parseParamArgs('speed=1,waypoints=[[0,0,0]]')).toEqual({ speed: 1, waypoints: [[0, 0, 0]] })
    expect(() => parseParamArgs('{"width": 0.8}}')).toThrow(/is not JSON/)
  })
})
