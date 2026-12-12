// @unlocked-realm: the TypeScript parser the CLI uses is not written for a frozen realm
import { describe, expect, it } from 'vitest'
// @ts-expect-error - a plain .mjs CLI helper, untyped
const { DefaultsError, setParamDefaults } = (await import('../../../scripts/lib/paramDefaults.mjs')) as {
  DefaultsError: new (message: string) => Error
  setParamDefaults: (source: string, values: Record<string, unknown>) => { text: string; changes: { key: string; from: string | undefined; to: string }[] }
}

const SCRIPT = `// a comment kept as it is
definePart({
  robot: { joints: ['j1'] },
  params: {
    "waypoints": {
      "type": "numberList",
      "default": [
        [0, 0]
      ],
      "label": "Waypoints"
    },
    readyTag: { type: 'tag', dir: 'out', stType: 'BOOL', default: '' },
    speed: { type: 'number', min: 1 },
  },
  step(ctx) { ctx.robot.step({}) },
})
`

describe('setParamDefaults', () => {
  it('replaces only the text of each default, and adds one to a spec that has none', () => {
    const { text, changes } = setParamDefaults(SCRIPT, { waypoints: [[1, 2], [3, 4]], readyTag: 'ST_Ready', speed: 90 })
    expect(changes).toEqual([
      { key: 'waypoints', from: '[[0,0]]', to: '[[1,2],[3,4]]' },
      { key: 'readyTag', from: "''", to: '"ST_Ready"' },
      { key: 'speed', from: undefined, to: '90' },
    ])
    expect(text).toContain('"default": [[1,2],[3,4]],\n      "label": "Waypoints"')
    expect(text).toContain(`stType: 'BOOL', default: "ST_Ready" }`)
    expect(text).toContain("speed: { default: 90, type: 'number', min: 1 }")
    expect(text.startsWith('// a comment kept as it is\n')).toBe(true)
    expect(text).toContain('step(ctx) { ctx.robot.step({}) },')
  })

  it('refuses a param the script does not declare, naming those it does', () => {
    expect(() => setParamDefaults(SCRIPT, { jobs: [] })).toThrow(DefaultsError)
    expect(() => setParamDefaults(SCRIPT, { jobs: [] })).toThrow('it has: waypoints, readyTag, speed')
  })

  it('refuses params it cannot find in the text', () => {
    expect(() => setParamDefaults('const P = {}\ndefinePart({ params: P })', { a: 1 })).toThrow('not written as an object literal')
    expect(() => setParamDefaults('export default 1', { a: 1 })).toThrow('no definePart')
  })
})
