import { describe, expect, it } from 'vitest'
import { SCENE_VERSION } from '../types'
import { MAX_COMMENTS, MAX_COMMENT_REPLIES, MAX_COMMENT_TEXT, validateComments, type ProjectComment } from './projectComment'
import { folderFilesToProject, projectToFolderFiles, PROJECT_MANIFEST, unreferencedProjectFiles } from './projectFolder'
import { oipBytesToProject, projectToOipBytes } from './projectArchive'
import { COMMENT_PROJECT_VERSION, PROJECT_VERSION, serializeProject, validateProject, type ProjectJSON } from './project'

const person = { kind: 'person' as const, name: 'Sam', id: 'browser-1' }
const agent = { kind: 'agent' as const, name: 'Agent', id: 'agent-1' }

const comment = (over: Partial<ProjectComment> = {}): ProjectComment => ({
  id: 'c1',
  number: 1,
  type: 'issue',
  text: 'This guard is too close to the aisle.\nMove it 300 mm.',
  author: person,
  created: '2026-01-31T09:30:00.000Z',
  target: { kind: 'part', part: 'deleted-guard', name: 'Guard', offset: [0.1, 0.25, -1] },
  view: { position: [4, 3, 4], target: [0, 0.5, 0], projection: 'perspective', person: { position: [3, 0, 3], yaw: 0.8 } },
  replies: [{ id: 'r1', text: 'Moved it.', author: agent, created: '2026-01-31T10:00:00Z' }],
  resolved: { by: person, at: '2026-01-31T11:00:00Z' },
  key: 'aisle-clearance',
  ...over,
})
const point = comment({ id: 'c2', number: 2, target: { kind: 'point', at: [1, 0, 2] }, replies: [], resolved: undefined, key: undefined })
// as JSON gives it, without the undefined fields
const COMMENTS = JSON.parse(JSON.stringify([comment(), point])) as ProjectComment[]

const project = (comments?: ProjectComment[]): ProjectJSON => ({
  version: PROJECT_VERSION,
  name: 'Line',
  scene: { version: SCENE_VERSION, parts: [] },
  ...(comments ? { comments } : {}),
})
const errorsOf = (raw: unknown): string => {
  const v = validateComments(raw)
  return v.ok ? '' : v.errors.join('\n')
}

describe('validateComments', () => {
  it('names the field that is wrong', () => {
    const cases: [object, RegExp][] = [
      [{ id: '../scene' }, /comments\[0\]\.id/],
      [{ number: 0 }, /\.number/],
      [{ type: 'praise' }, /\.type/],
      [{ text: '  ' }, /\.text/],
      [{ text: 'x'.repeat(MAX_COMMENT_TEXT + 1) }, /\.text is longer/],
      [{ author: { kind: 'robot', name: 'A', id: 'a' } }, /\.author\.kind/],
      [{ created: 'yesterday' }, /\.created/],
      [{ target: { kind: 'point', at: [0, null, 0] } }, /\.target\.at/],
      [{ view: undefined }, /\.view/],
      [{ view: { ...comment().view, person: { position: [0, 0], yaw: 0 } } }, /\.view\.person\.position/],
      [{ view: { ...comment().view, person: { position: [0, 0, 0] } } }, /\.view\.person\.yaw/],
      [{ replies: [{ id: 'r', text: 'x', author: person }] }, /\.replies\[0\]\.created/],
      [{ replies: Array.from({ length: MAX_COMMENT_REPLIES + 1 }, (_, i) => ({ ...comment().replies[0], id: `r${i}` })) }, /\.replies holds more/],
      [{ resolved: true }, /\.resolved/],
      [{ mood: 'cross' }, /\.mood is not a field/],
    ]
    for (const [over, message] of cases) expect(errorsOf([{ ...comment(), ...over }])).toMatch(message)
    expect(errorsOf(Array.from({ length: MAX_COMMENTS + 1 }, (_, i) => comment({ id: `c${i}`, number: i + 1 })))).toMatch(/holds more/)
    expect(errorsOf([comment(), comment({ id: 'C1', number: 2 })])).toMatch(/duplicate/)
  })

  it('gives a number used twice to the lower id, whatever the order', () => {
    const clash = [comment({ id: 'b' }), comment({ id: 'a' }), comment({ id: 'c', number: 2 })]
    const numbers = (list: ProjectComment[]): object => {
      const v = validateComments(list)
      if (!v.ok) throw new Error(v.errors.join())
      expect(v.repairs).toHaveLength(1)
      return Object.fromEntries(v.comments.map((c) => [c.id, c.number]))
    }
    expect(numbers(clash)).toEqual({ a: 1, c: 2, b: 3 })
    expect(numbers([...clash].reverse())).toEqual({ a: 1, c: 2, b: 3 })
  })
})

describe('a project with comments', () => {
  it('saves as format 12, and as before without any', () => {
    const doc = JSON.parse(serializeProject(project(COMMENTS))) as { version: number }
    expect(doc.version).toBe(COMMENT_PROJECT_VERSION)
    expect(serializeProject(project([]))).toBe(serializeProject(project()))
    expect(projectToFolderFiles(project([]))).toEqual(projectToFolderFiles(project()))
    expect((JSON.parse(serializeProject(project())) as { version: number }).version).toBe(PROJECT_VERSION)
  })

  it('comes back unchanged from a document, a folder and a .oip', async () => {
    const files = projectToFolderFiles(project(COMMENTS))
    const manifest = JSON.parse(files.find((f) => f.path === PROJECT_MANIFEST)!.contents as string) as { version: number; comments: string[] }
    expect(manifest.version).toBe(COMMENT_PROJECT_VERSION)
    expect(manifest.comments).toEqual(['comments/c1.comment.json', 'comments/c2.comment.json'])
    expect(unreferencedProjectFiles(files)).toEqual([])
    for (const back of [
      validateProject(JSON.parse(serializeProject(project(COMMENTS)))),
      folderFilesToProject(files),
      await oipBytesToProject(await projectToOipBytes(project(COMMENTS))),
    ]) {
      expect(back.ok && back.project.comments).toEqual(COMMENTS)
      expect(back.ok && back.repairs).toBeUndefined()
    }
  })

  it('is refused over a malformed or missing comment, which the next save would otherwise delete', () => {
    const files = projectToFolderFiles(project(COMMENTS))
    const broken = folderFilesToProject(files.map((f) => (f.path === 'comments/c2.comment.json' ? { ...f, contents: '{ "number": 2 }' } : f)))
    expect(!broken.ok && broken.errors.join()).toMatch(/comments\[1\]\.text/)
    const missing = folderFilesToProject(files.filter((f) => f.path !== 'comments/c2.comment.json'))
    expect(!missing.ok && missing.errors.join()).toMatch(/comments\/c2\.comment\.json/)
  })
})
