// The agent guide is derived from the document, because a hand-written context file becomes wrong the
// first time a tag is renamed. These specs pin the derivation (the tag table, the direction mapping, the
// placeable-package list) rather than the prose around it.

import { describe, expect, it } from 'vitest'
import { agentGuideMarkdown } from './agentGuide'
import type { GuideDoc, PartExtent } from './agentGuide'
import type { ParamSchema } from './parts/partApi'

/** A scene shaped like the real thing: parts referring to packages the scene embeds. */
function scene(params: ParamSchema, partParams: Record<string, unknown>, partName?: string): unknown {
  return {
    version: 4,
    parts: [{ id: 'p1', type: 'part', packageId: 'acme.belt', position: [0, 0, 0], params: partParams, ...(partName ? { name: partName } : {}) }],
    packages: [{ id: 'acme.belt', name: 'Belt', params }],
  }
}

function doc(sceneJson: unknown): GuideDoc {
  return {
    name: 'Test Line',
    scene: { id: 'scene', name: 'Test Line', scenePath: 'scene.json', programPaths: ['plc/Latch.st', 'plc/Cell.ld', 'plc/program.st'], scene: sceneJson },
  }
}

const TAG_SPECS: ParamSchema = {
  runTag: { type: 'tag', dir: 'in', stType: 'BOOL', default: '' },
  runningTag: { type: 'tag', dir: 'out', stType: 'BOOL', default: '' },
  speedTag: { type: 'tag', dir: 'in', stType: 'REAL', default: '' },
  length: { type: 'number', default: 2 },
}

describe('the tag table', () => {
  it('lists wired tag names with their PLC directions and types', () => {
    const md = agentGuideMarkdown(doc(scene(TAG_SPECS, { runTag: 'Motor', runningTag: 'Running', speedTag: 'Belt1Speed' })))
    expect(md).toContain('| `Motor` | program writes | BOOL |')
    expect(md).toContain('| `Running` | program reads | BOOL |')
    expect(md).toContain('| `Belt1Speed` | program writes | REAL |')
  })

  it('shows a single zero-based PLC array for each indexed port', () => {
    const md = agentGuideMarkdown(doc(scene({
      eyes: { type: 'tag', dir: 'in', length: 10000, default: 'Eye' },
      counts: { type: 'tag', dir: 'out', stType: 'DINT', length: 10000, default: 'Count' },
    }, {})))
    expect(md).toContain('| `Eye` | program writes | ARRAY[0..9999] OF BOOL |')
    expect(md).toContain('| `Count` | program reads | ARRAY[0..9999] OF DINT |')
    expect(md).not.toContain('more tags not listed')
  })

  it('skips unset tags - an empty tag param wires nothing', () => {
    const md = agentGuideMarkdown(doc(scene(TAG_SPECS, { runTag: 'Motor', speedTag: '' })))
    expect(md).toContain('`Motor`')
    expect(md).not.toMatch(/\| `` \|/)
  })

  it('ignores non-tag params (a length is not a tag)', () => {
    const md = agentGuideMarkdown(doc(scene(TAG_SPECS, { length: 3, runTag: 'Motor' })))
    expect(md).not.toMatch(/\| `3` \|/)
  })

  it('names the part by its author-given name, falling back to its id', () => {
    expect(agentGuideMarkdown(doc(scene(TAG_SPECS, { runTag: 'M' }, 'Infeed belt')))).toContain('Infeed belt')
    expect(agentGuideMarkdown(doc(scene(TAG_SPECS, { runTag: 'M' })))).toContain('p1')
  })

  it('reports both parts when two share one tag, rather than collapsing them', () => {
    const two = {
      version: 4,
      parts: [
        { id: 'a', type: 'part', packageId: 'acme.belt', params: { runTag: 'Shared' }, name: 'A' },
        { id: 'b', type: 'part', packageId: 'acme.belt', params: { runTag: 'Shared' }, name: 'B' },
      ],
      packages: [{ id: 'acme.belt', name: 'Belt', params: TAG_SPECS }],
    }
    const rows = agentGuideMarkdown(doc(two)).split('\n').filter((l) => l.includes('`Shared`'))
    expect(rows).toHaveLength(2)
  })
})

describe('the placeable-package table', () => {
  it('lists every package the scene embeds, with its settable params', () => {
    const md = agentGuideMarkdown(doc(scene(TAG_SPECS, { runTag: 'M' })))
    expect(md).toContain('`acme.belt`')
    expect(md).toContain('`length`')
  })

  it('omits hidden params - they are not the author\'s to set', () => {
    const withHidden: ParamSchema = { ...TAG_SPECS, reverse: { type: 'boolean', default: false, hidden: true } }
    expect(agentGuideMarkdown(doc(scene(withHidden, {})))).not.toContain('`reverse`')
  })

  it('identifies the command to add a part', () => {
    const md = agentGuideMarkdown(doc(scene(TAG_SPECS, {})))
    expect(md).toContain('npm run add-part')
  })
})

describe('robustness', () => {
  it('handles a scene with no embedded packages without throwing', () => {
    const md = agentGuideMarkdown(doc({ version: 4, parts: [{ id: 'x', type: 'part', packageId: 'gone' }] }))
    expect(md).toContain('uses no part packages yet')
  })

  it('lists a package the scene carries no copy of, through resolve (a project scene: library and built-ins)', () => {
    const scene = { version: 4, parts: [{ id: 'b1', type: 'part', packageId: 'oip.belt', params: { runTag: 'Motor' } }] }
    const md = agentGuideMarkdown(doc(scene), { resolve: (id) => (id === 'oip.belt' ? { name: 'Belt Conveyor', params: TAG_SPECS } : undefined) })
    expect(md).toContain('Belt Conveyor')
    expect(md).toContain('Motor') // its tag is in the PLC table, read through the resolved schema
  })

  it('handles an empty and a malformed scene', () => {
    expect(agentGuideMarkdown(doc({ version: 4, parts: [] }))).toContain('This scene is empty')
    expect(() => agentGuideMarkdown(doc(null))).not.toThrow()
    expect(() => agentGuideMarkdown({ scene: { id: 'scene', scenePath: 'scene.json' } })).not.toThrow()
  })

  it('escapes a pipe in a tag or part name so the markdown table survives it', () => {
    const md = agentGuideMarkdown(doc(scene(TAG_SPECS, { runTag: 'a|b' }, 'x|y')))
    expect(md).toContain('a\\|b')
    expect(md).toContain('x\\|y')
  })

  it('bounds the parameter and tag previews of a wide scalar interface', () => {
    const params: ParamSchema = { hidden: { type: 'number', hidden: true, default: 1 } }
    for (let i = 19999; i >= 0; i--) {
      params[`pin${i}`] = { type: 'tag', dir: i < 10000 ? 'in' : 'out', default: `T${String(i).padStart(5, '0')}` }
    }
    const d = doc(scene(params, {}))
    for (const door of ['files', 'tools'] as const) {
      const md = agentGuideMarkdown(d, { door })
      expect(md).toContain('19960 more tags not listed')
      expect(md).toContain('`pin19960` (+19960 more)')
      expect(md).not.toContain('`pin19959`')
      expect(md).toContain('| `T00039` |')
      expect(md).not.toContain('| `T00040` |')
      expect(md.indexOf('| `T00000` |')).toBeLessThan(md.indexOf('| `T00039` |'))
      expect(md).toContain(door === 'tools' ? '`nextOffset`' : 'npm run catalog')
    }
  })
})

describe('the extent column', () => {
  // In a trial, an agent failed to place a despawner in four guesses and got it right first try from
  // `x -1..1, y 0..1, z -1..1`. A part is a volume, and the document carries its parameters but never its size.
  const withMeasure = (e: PartExtent | null) =>
    agentGuideMarkdown(doc(scene(TAG_SPECS, { runTag: 'M' })), { measure: () => e })

  it('reports the span about the origin, not a bare size', () => {
    expect(withMeasure({ hx: 3, hz: 0.762, y0: -0.4, y1: 0.05 })).toContain('x -3..3, y -0.4..0.05, z -0.762..0.762')
  })

  it('shows a centre-origin part as symmetric and a tail-origin part as starting at 0', () => {
    expect(withMeasure({ hx: 2, hz: 1, y0: 0, y1: 1 })).toContain('x -2..2')
    expect(withMeasure({ hx: 2, cx: 2, hz: 1, y0: 0, y1: 1 })).toContain('x 0..4')
  })

  it('omits the whole column when nothing can be measured, rather than printing zeros', () => {
    // the cold-registry case: a wrong number here would be worse than a missing one
    const md = withMeasure(null)
    expect(md).not.toContain('Extent about its position')
    expect(md).toContain('| Package | Name | Shape handles |')
  })

  it('omits it entirely when no measure function is supplied', () => {
    expect(agentGuideMarkdown(doc(scene(TAG_SPECS, {})))).not.toContain('Extent about its position')
  })

  it('survives a measure function that throws', () => {
    const md = agentGuideMarkdown(doc(scene(TAG_SPECS, { runTag: 'M' })), {
      measure: () => {
        throw new Error('registry cold')
      },
    })
    expect(md).toContain('`acme.belt`')
    expect(md).not.toContain('Extent about its position')
  })

  it('rounds to millimetres instead of leaking float noise', () => {
    expect(withMeasure({ hx: 2.2500000000004, hz: 1, y0: 0, y1: 0.1 })).toContain('x -2.25..2.25')
  })
})

describe('every JSON example is valid JSON', () => {
  // A snippet the agent cannot paste is worse than none. `//` comments inside a ```json block would
  // lead readers to write test files that fail to parse.
  it('parses every ```json fence in the guide', () => {
    const md = agentGuideMarkdown(doc(scene(TAG_SPECS, { runTag: 'M' })))
    const fences = [...md.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1]!)
    expect(fences.length).toBeGreaterThan(0)
    for (const body of fences) {
      // a fragment showing one field is wrapped so it parses as the object it belongs to
      const text = body.trim().startsWith('{') ? body : `{${body}}`
      expect(() => JSON.parse(text), `not valid JSON:\n${body}`).not.toThrow()
    }
  })
})

describe('the guide an agent reads through the tools (get_guide)', () => {
  const tools = agentGuideMarkdown(doc(scene(TAG_SPECS, { runTag: 'Motor' })), { door: 'tools' })

  it('names the tools, and none of the files or CLIs an agent at the folder uses', () => {
    for (const tool of ['set_program', 'run_test', 'manage_test', 'apply_edits', 'get_catalog', 'capture_view', 'open_project']) expect(tools).toContain(`\`${tool}\``)
    expect(tools).toMatch(/`trace: \["A", "B"\]`/)
    expect(tools).not.toMatch(/npm run|project\.json|scene\.json|tests\/|AGENTS\.md|GENERATED/)
  })
})
