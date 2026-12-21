import initContacts from '../../sim/contactModule'
import { afterEach, describe, expect, it } from 'vitest'
import { unregisterPackage } from '../../core/parts/partRegistry'
import { PROJECT_VERSION } from '../../core/project/project'
import type { ProjectJSON } from '../../core/project/project'
import { validateTestSpec } from '../../core/project/projectTest'
import type { TestSpec } from '../../core/project/projectTest'
import { SCENE_VERSION } from '../../core/types'
import type { SdkPart } from '../../core/types'
import { buildPackage } from '../../sim/buildPackage'
import { runProjectTest } from './projectTestRunner'

// A text tag, end to end: a part writes text (ctx.writeText) that a program reads in a STRING input, and reads text
// (ctx.readText) the program writes to a STRING output. A test states text as {"text": "..."}.

const Contacts = await initContacts()

// A scanner that publishes a label once `armed`, and shows back what the program answers with.
const SCANNER = `
definePart({
  joints: ['j1'],
  params: {
    codeTag: { type: 'tag', dir: 'out', stType: 'STRING', default: 'Code' },
    routeTag: { type: 'tag', dir: 'in', stType: 'STRING', default: 'Route' },
    lenTag: { type: 'tag', dir: 'out', stType: 'INT', default: 'RouteLen' },
    armTag: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Arm' },
    label: { type: 'string', default: 'LOT-7A/0042' },
  },
  step(ctx) {
    ctx.writeText(ctx.params.codeTag, ctx.readTag(ctx.params.armTag) ? ctx.params.label : '')
    ctx.writeNumber(ctx.params.lenTag, ctx.readText(ctx.params.routeTag).length)
    // a text tag is neither a bit nor a number (read through a local name: check-part refuses the calls written out)
    const route = ctx.params.routeTag
    ctx.writeTag('RouteAsBit', ctx.readTag(route))
    ctx.writeNumber('RouteAsNumber', ctx.readNumber(route))
  },
})
`

const PROGRAM = `
VAR_INPUT
  Code : STRING[8];
  RouteLen : INT;
  Go : BOOL;
END_VAR
VAR_OUTPUT
  Route : STRING;
  Arm : BOOL;
  Seen : STRING;
  Speed : REAL;
END_VAR
Arm := Go;
Seen := Code;
Speed := 1.5;
IF LEFT(Code, 3) = 'LOT' THEN
  Route := CONCAT('lane-', RIGHT(Code, 2));
ELSE
  Route := '';
END_IF;
`

const part = (label?: string): SdkPart => ({ id: 's', type: 'part', packageId: 'test.scanner', position: [0, 0, 0], rotationY: 0, params: label === undefined ? {} : { label } }) as SdkPart

function project(label?: string): ProjectJSON {
  const pkg = buildPackage(
    {
      id: 'test.scanner',
      name: 'Scanner',
      geometry: {
        kind: 'rig',
        links: [
          { name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] },
          { name: 'arm', parent: 'base', shape: { kind: 'box', size: [0.1, 0.1, 0.1] }, offset: [0, 0.2, 0] },
        ],
        joints: [{ name: 'j1', link: 'arm', type: 'revolute', axis: [0, 1, 0], min: -1, max: 1 }],
      },
    },
    SCANNER,
  )
  return { version: PROJECT_VERSION, name: 'Text tags', packages: [pkg], scene: { version: SCENE_VERSION, parts: [part(label)] }, stProgram: PROGRAM }
}

describe('a text tag between a part and a program', () => {
  afterEach(() => unregisterPackage('test.scanner'))

  it('carries a part\'s text to a STRING input, cut to the variable\'s length, and the program\'s text back', () => {
    const spec: TestSpec = {
      duration: 1,
      inputs: [{ at: 0.4, tag: 'Go', value: true }],
      checks: [
        { at: 0.2, tag: 'Seen', equals: { text: '' } },
        // STRING[8] keeps eight characters of 'LOT-7A/0042'
        { eventually: true, tag: 'Seen', equals: { text: 'LOT-7A/0' } },
        { eventually: true, tag: 'Route', equals: { text: 'lane-/0' } },
        { eventually: true, tag: 'RouteLen', equals: 7 },
        { always: true, tag: 'RouteAsBit', equals: false },
        { always: true, tag: 'RouteAsNumber', equals: 0 },
        // a number beside the text still travels
        { at: 0.9, tag: 'Speed', equals: 1.5 },
        { at: 0.9, tag: 'Seen', notEquals: { text: 'LOT-7A/0042' } },
      ],
    }
    const result = runProjectTest(Contacts, project(), spec)
    expect(result.checks.filter((c) => !c.ok).map((c) => c.detail)).toEqual([])
    expect(result.ok).toBe(true)
  })

  it('fails a text check that does not hold, naming both texts', () => {
    const spec: TestSpec = { duration: 1, inputs: [{ at: 0.1, tag: 'Go', value: true }], checks: [{ at: 0.9, tag: 'Route', equals: { text: 'lane-99' } }] }
    const result = runProjectTest(Contacts, project(), spec)
    expect(result.ok).toBe(false)
    expect(result.checks[0]!.detail).toContain('lane-/0')
  })

  it('takes text as a test input, and a numeric barcode stays text', () => {
    // no part arms itself here: the test writes the label the scanner would
    const spec: TestSpec = {
      duration: 1,
      inputs: [{ at: 0.3, tag: 'Code', value: { text: 'LOT00012' } }],
      checks: [
        { eventually: true, tag: 'Seen', equals: { text: 'LOT00012' } },
        { eventually: true, tag: 'Route', equals: { text: 'lane-12' } },
      ],
    }
    const result = runProjectTest(Contacts, project(), spec)
    expect(result.checks.filter((c) => !c.ok).map((c) => c.detail)).toEqual([])
  })

  it('refuses text where a spec compares numbers', () => {
    const bad = validateTestSpec({ duration: 1, checks: [{ at: 0.5, tag: 'Seen', min: { text: 'a' } }] })
    expect(bad.ok).toBe(false)
    const quoted = validateTestSpec({ duration: 1, checks: [{ at: 0.5, tag: 'Seen', equals: 'LOT-7A' }] })
    expect(quoted.ok).toBe(false)
    if (!quoted.ok) expect(quoted.errors.join(' ')).toContain('{"text": "..."}')
  })
})
