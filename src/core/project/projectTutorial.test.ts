import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PROJECT_VERSION, serializeProject, validateProject } from './project'
import type { ProjectJSON } from './project'
import { folderFilesToProject, isBinaryProjectFile, projectToFolderFiles, PROJECT_MANIFEST, unreferencedProjectFiles } from './projectFolder'
import { oipBytesToProject, projectToOipBytes } from './projectArchive'
import { isReadableTutorial, TUTORIAL_CONDITIONS, TUTORIAL_CONTROLS, TUTORIAL_PLACES, tutorialPartRefs, tutorialTextRuns, validateTutorial, validateTutorials } from './projectTutorial'
import { SCENE_VERSION } from '../types'

// a 1x1 PNG
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

const gripper = (): Record<string, unknown> => ({
  format: 1,
  id: 'make-a-gripper',
  title: 'Make a gripper',
  summary: 'Open the gripper part and give it a joint.',
  onOpen: 'start',
  start: { program: 'VAR_OUTPUT\n  Grip : BOOL;\nEND_VAR\n' },
  steps: [
    { title: 'Welcome', text: 'This walks you through the gripper.\n\nPress Continue.', image: 'gripper.png' },
    { title: 'Open the part', text: 'Open the gripper in the Part Editor.', spotlight: 'scene', advance: { when: 'partOpened', part: 'course.gripper' } },
    { title: 'Add a joint', text: 'Add a joint to the finger.', spotlight: 'inspector', advance: { when: 'jointAdded' } },
    { title: 'Tag it', text: 'Type **Grip** into the tag field.', spotlight: { place: 'inspector-field', param: 'tag' }, advance: { when: 'paramValue', param: 'tag', equals: 'Grip' } },
    { title: 'Run', text: 'Press Play.', spotlight: 'play', advance: { when: 'running' }, dim: false },
    { title: 'Watch', text: 'Wait for the gripper to close.', advance: { when: 'tagValue', tag: 'Closed', equals: true, times: 3 }, view: { parts: ['Gripper'] } },
    { title: 'Check', text: 'Open Problems.', spotlight: 'problems', advance: { when: 'problemsClear' } },
    { title: 'Prove it', text: 'Run the tests.', advance: { when: 'testsPassed', test: 'The gripper closes' } },
    { title: 'Find the timer', text: 'Look at this line.', spotlight: { place: 'program-text', text: 'Hold(IN :=' }, advance: { when: 'programUses', name: 'TON' } },
    { title: 'Order', text: 'Watch the order.', advance: { when: 'tagSequence', tags: ['Close', 'Closed'] } },
    { title: 'Compile', text: 'Make it compile.', advance: { when: 'programCompiles' } },
    { title: 'Check', text: 'What does a TON do?', question: { choices: ['Delays turning on', 'Delays turning off'], answer: 0, explain: 'Q follows IN after PT.' } },
  ],
})

const errorsOf = (raw: unknown): string => {
  const v = validateTutorial(raw)
  return v.ok ? '' : v.errors.join('\n')
}

describe('a tutorial file', () => {
  it('accepts replay conditions but rejects actions and ambiguous or invalid targets', () => {
    const lesson = (fields: Record<string, unknown>) => ({ ...gripper(), steps: [{ title: 'Review', text: 'Inspect the fall.', spotlight: 'replay-timeline', ...fields }] })
    const at = (fields: Record<string, unknown>) => errorsOf(lesson({ advance: { when: 'replayAt', ...fields } }))
    expect(at({ time: 0 })).toBe('')
    expect(at({ event: 'dropped', occurrence: 2, offset: -1, tolerance: 0.1 })).toBe('')
    for (const bad of [{}, { event: 'other' }, { time: -1 }, { time: 2, event: 'lost' }, { time: 1, offset: 1 },
      { event: 'lost', occurrence: 0 }, { event: 'lost', offset: Infinity }, { time: 2, tolerance: 0 }, { time: 2, selector: '.rec-strip' }])
      expect(at(bad)).not.toBe('')
    expect(errorsOf(lesson({ run: { when: 'replayOpen' } }))).toMatch(/run is not a step field/)
  })

  it('reads every field the format has', () => {
    const v = validateTutorial(gripper())
    expect(v.ok && v.tutorial).toEqual(gripper())
  })

  it('refuses what it does not know, by name and place, so a misspelling is not silently a Continue step', () => {
    const step = (s: Record<string, unknown>): unknown => ({ ...gripper(), steps: [{ title: 'T', text: 'x', ...s }] })
    expect(errorsOf(step({ spotlight: 'playButton' }))).toMatch(/steps\[0\]\.spotlight must name a place/)
    expect(errorsOf(step({ spotlight: { place: 'inspector-field' } }))).toMatch(/needs "param"/)
    expect(errorsOf(step({ spotlight: { place: 'placed-part', name: 'Transfer' } }))).toBe('')
    expect(errorsOf(step({ spotlight: { place: 'placed-part' } }))).toMatch(/needs "name"/)
    expect(errorsOf(step({ spotlight: { place: 'placed-part', name: 'Transfer', node: 'eye', label: 'Centre eye' } }))).toBe('')
    expect(errorsOf(step({ spotlight: { place: 'placed-part', name: 'Transfer', node: 3 } }))).toMatch(/spotlight\.node must be a name/)
    expect(errorsOf(step({ spotlight: { place: 'part-card', part: 'oip.box', node: 'eye' } }))).toMatch(/node is not something the place "part-card" takes/)
    expect(errorsOf(step({ spotlight: { place: 'play', selector: '.x' } }))).toMatch(/selector is not something the place "play" takes/)
    expect(errorsOf(step({ advance: { when: 'simRunning' } }))).toMatch(/advance\.when must be one of/)
    expect(errorsOf(step({ advance: { when: 'tagValue', tag: 'A' } }))).toMatch(/"tagValue" needs "equals"/)
    expect(errorsOf(step({ advance: { when: 'running', after: 3 } }))).toMatch(/after is not something "running" takes/)
    expect(errorsOf(step({ action: 'click' }))).toMatch(/action is not a step field/)
    expect(errorsOf(step({ advance: { when: 'tagValue', tag: 'A', equals: true, times: 0 } }))).toMatch(/times must be a whole number from 1/)
    expect(errorsOf(step({ advance: { when: 'tagValue', tag: 'A', equals: true, times: 1.5 } }))).toMatch(/times must be a whole number/)
    expect(errorsOf(step({ view: { parts: [] } }))).toMatch(/view\.parts must list 1 to 20 placed parts/)
    expect(errorsOf(step({ view: { parts: ['A'], position: [0, 1, 2] } }))).toMatch(/position is not something a view takes/)
    expect(errorsOf(step({ view: 'Gripper' }))).toMatch(/view\.parts must list/)
    expect(errorsOf(step({ advance: { when: 'tagSequence', tags: ['A'] } }))).toMatch(/tags must be a list of 2 to 10 names/)
    expect(errorsOf(step({ question: { choices: ['a'], answer: 0 } }))).toMatch(/choices must list 2 to 6 answers/)
    expect(errorsOf(step({ question: { choices: ['a', 'b'], answer: 2 } }))).toMatch(/answer must be the right choice/)
    expect(errorsOf(step({ question: { choices: ['a', 'b'], answer: 0, script: 'x' } }))).toMatch(/script is not something a question takes/)
    expect(errorsOf(step({ question: { choices: ['a', 'b'], answer: 0 }, advance: { when: 'running' } }))).toMatch(/a question and an advance/)
    expect(errorsOf(step({ advance: { when: 'jointValue', node: 'ZSlide', axis: [0, 1] } }))).toMatch(/axis must be three numbers/)
    expect(errorsOf(step({ advance: { when: 'jointValue', node: 'ZSlide', max: '0.1' } }))).toMatch(/max must be a number/)
    expect(errorsOf(step({ advance: { when: 'jointValue', max: 0.1 } }))).toMatch(/"jointValue" needs "node"/)
    expect(errorsOf(step({ advance: { when: 'jointValue', node: 'ZSlide', type: 'prismatic', axis: [0, -1, 0], min: 0, max: 0.1, control: 'twoPositions', time: 0.6 } }))).toBe('')
    expect(errorsOf(step({ advance: { when: 'gripValue', node: 'ZSlide', size: [0.05, 0.03, 0.05], centre: [0, 0, 0], part: 'course.segment' } }))).toBe('')
    expect(errorsOf(step({ advance: { when: 'magazineValue', node: 'magazine', part: 'course.segment', amount: 3, pitch: 0.027, out: 'zMinus', travel: 0.06, offset: [0, 0.06, 0.1], control: 'tag' } }))).toBe('')
    expect(errorsOf(step({ advance: { when: 'magazineValue', part: 'course.segment' } }))).not.toBe('')
    // a word of a fixed list is checked against it: one outside it could never hold
    expect(errorsOf(step({ advance: { when: 'magazineValue', node: 'magazine', out: 'zminus' } }))).toContain('out must be one of: down, xPlus')
    expect(errorsOf(step({ advance: { when: 'jointValue', node: 'ZSlide', control: 'two-positions' } }))).toContain('control must be one of')
    expect(errorsOf(step({ advance: { when: 'gripValue', node: 'grip', offset: [-0.1, 0.15, 0.07], takes: 'part', control: 'grip' } }))).toBe('')
    const two = [{ text: 'Type', spotlight: { place: 'inspector-control', control: 'joint-type' }, advance: { when: 'jointValue', node: 'ZSlide', type: 'prismatic' } }, { text: 'Max', advance: { when: 'jointValue', node: 'ZSlide', max: 0.1 } }]
    expect(errorsOf(step({ actions: two }))).toBe('')
    expect(errorsOf(step({ actions: [two[0]] }))).toMatch(/actions must list 2 to 8 things to do/)
    expect(errorsOf(step({ actions: two, advance: { when: 'running' } }))).toMatch(/actions and an advance/)
    expect(errorsOf(step({ actions: [two[0], { text: 'Max' }] }))).toMatch(/actions\[1\] needs an advance/)
    expect(errorsOf(step({ actions: [two[0], { ...two[1], click: true }] }))).toMatch(/click is not something an action takes/)
    expect(errorsOf(step({ actions: [two[0], { ...two[1], spotlight: { place: 'placed-part', name: 'A' } }] }))).toMatch(/cannot be a placed part/)
    expect(errorsOf({ ...gripper(), start: { program: 5 } })).toMatch(/start\.program must be the program's text/)
    expect(errorsOf({ ...gripper(), start: { program: '', scene: {} } })).toMatch(/scene is not something a start takes/)
    expect(errorsOf(step({ image: '../secret.png' }))).toMatch(/image must be a file name/)
    expect(errorsOf(step({ image: 'drawing.svg' }))).toMatch(/image must be a file name/)
    expect(errorsOf(step({ video: 'close.mp4' }))).toBe('')
    expect(errorsOf(step({ video: 'close.gif' }))).toMatch(/video must be a file name .* ending \.mp4 or \.webm/)
    expect(errorsOf(step({ video: 'close.mp4', image: 'gripper.png' }))).toMatch(/an image and a video/)
    expect(errorsOf({ ...gripper(), steps: [] })).toMatch(/steps must be a list/)
    expect(errorsOf({ ...gripper(), script: 'x' })).toMatch(/script is not a tutorial field/)
    expect(errorsOf({ ...gripper(), format: undefined })).toMatch(/format must be 1/)
    expect(errorsOf({ ...gripper(), onOpen: 'always' })).toMatch(/onOpen must be one of: offer, start, quiet/)
    expect(errorsOf({ ...gripper(), onOpen: 'quiet' })).toBe('')
  })

  it('reads the phrases of a text that name a placed part, with the node when one is given', () => {
    const text = 'Cases reach [the transfer](part:Right-angle transfer) and its [centre eye](part:xf#eye_PE_Centre). Type **Run**.'
    expect(tutorialTextRuns(text)).toEqual([
      'Cases reach ',
      { text: 'the transfer', name: 'Right-angle transfer' },
      ' and its ',
      { text: 'centre eye', name: 'xf', node: 'eye_PE_Centre' },
      '. Type **Run**.',
    ])
    expect(tutorialPartRefs(text).map((r) => r.name)).toEqual(['Right-angle transfer', 'xf'])
    // brackets that are not that form stay text: an array index, a link to somewhere else
    expect(tutorialTextRuns('Set Lane[2] (the second) and read [this](https://example.org).')).toEqual(['Set Lane[2] (the second) and read [this](https://example.org).'])
    expect(tutorialTextRuns('')).toEqual([])
  })

  it('names a tutorial from its title when a one-file document gives it no id', () => {
    const { id: _id, ...noId } = gripper()
    const v = validateTutorial(noId)
    expect(v.ok && v.tutorial.id).toBe('Make-a-gripper')
  })

  it('keeps a tutorial in a later format as written, and does not run it', () => {
    const newer = { format: 2, id: 'later', title: 'Later', steps: [{ kind: 'quiz' }], scoring: { pass: 3 } }
    const v = validateTutorial(newer)
    expect(v.ok && v.tutorial).toEqual(newer)
    expect(v.ok && isReadableTutorial(v.tutorial)).toBe(false)
  })

  it('has a field list for every condition and an argument rule for every place', () => {
    expect(Object.keys(TUTORIAL_CONDITIONS).length).toBeGreaterThan(8)
    for (const arg of Object.values(TUTORIAL_PLACES)) expect([null, 'tab', 'part', 'param', 'text', 'name', 'control', 'choice']).toContain(arg)
  })

  it('takes an Inspector control by its name from the list, and refuses any other', () => {
    const withSpot = (spotlight: unknown): string => {
      const t = gripper()
      const steps = t.steps as Record<string, unknown>[]
      const v = validateTutorial({ ...t, steps: [{ ...steps[0], spotlight }] })
      return v.ok ? '' : v.errors.join('\n')
    }
    expect(withSpot({ place: 'inspector-control', control: 'add-joint' })).toBe('')
    expect(withSpot({ place: 'inspector-control', control: 'button.danger' })).toContain('control must be one of')
    expect(withSpot({ place: 'inspector-control' })).toContain('needs "control"')
    expect(withSpot({ place: 'import-choice', choice: 'product' })).toBe('')
    expect(withSpot({ place: 'import-choice', choice: 'anything' })).toContain('choice must be one of')
    expect(withSpot({ place: 'part-edit', part: 'user.base' })).toBe('')
    expect(withSpot('close-part')).toBe('')
    expect(Object.keys(TUTORIAL_CONTROLS)).toContain('test-motion')
  })
})

describe('tutorial pictures', () => {
  const images = (list: unknown): string => {
    const v = validateTutorials([gripper()], list)
    return v.ok ? '' : v.errors.join('\n')
  }
  it('needs every picture a step shows, as the type its name says', () => {
    expect(images([{ name: 'gripper.png', data: PNG }])).toBe('')
    expect(images([])).toMatch(/shows "gripper\.png", which is not in tutorials\/images/)
    expect(images([{ name: 'gripper.png', data: btoa('<svg onload=alert(1)>') }])).toMatch(/not the kind of picture its name says/)
    expect(images([{ name: 'gripper.png', data: '***' }])).toMatch(/not base64/)
  })
  it('keeps a short clip as it keeps a picture, checked to be the video its name says', () => {
    const withClip = { ...gripper(), steps: [{ title: 'Watch', text: 'The gripper closes.', video: 'close.mp4' }] }
    const clips = (list: unknown): string => {
      const v = validateTutorials([withClip], list)
      return v.ok ? '' : v.errors.join('\n')
    }
    // an MP4 starts with a box length and "ftyp"
    const head = String.fromCharCode(0, 0, 0, 24) + 'ftypmp42'
    const MP4 = btoa(head + 'isom')
    expect(clips([{ name: 'close.mp4', data: MP4 }])).toBe('')
    expect(clips([])).toMatch(/shows "close\.mp4", which is not in tutorials\/images/)
    expect(clips([{ name: 'close.mp4', data: PNG }])).toMatch(/not the kind of clip its name says/)
    expect(clips([{ name: 'close.mp4', data: btoa(head + 'x'.repeat(8 * 1024 * 1024)) }])).toMatch(/larger than 8 MB/)
    expect(isBinaryProjectFile('tutorials/images/close.mp4')).toBe(true)
    expect(isBinaryProjectFile('tutorials/images/close.webm')).toBe(true)
    expect(isBinaryProjectFile('tutorials/images/close.mov')).toBe(false)
    // it is a file of its own in the folder, as bytes
    const project = { version: PROJECT_VERSION, name: 'Course', scene: { version: SCENE_VERSION, parts: [] }, tutorials: [withClip], tutorialImages: [{ name: 'close.mp4', data: MP4 }] }
    const files = projectToFolderFiles(project as unknown as ProjectJSON)
    expect(files.find((x) => x.path === 'tutorials/images/close.mp4')!.contents).toBeInstanceOf(Uint8Array)
  })
  it('leaves out a picture no step shows', () => {
    const v = validateTutorials([gripper()], [{ name: 'gripper.png', data: PNG }, { name: 'spare.png', data: PNG }])
    expect(v.ok && v.images.map((i) => i.name)).toEqual(['gripper.png'])
    expect(v.ok && v.repairs.join()).toMatch(/spare\.png/)
  })
  it('refuses two tutorials whose ids differ only in case', () => {
    const v = validateTutorials([gripper(), { ...gripper(), id: 'Make-A-Gripper' }], [{ name: 'gripper.png', data: PNG }])
    expect(!v.ok && v.errors.join()).toMatch(/duplicate/)
  })
})

describe('a project with tutorials', () => {
  const project = (): ProjectJSON =>
    ({
      version: PROJECT_VERSION,
      name: 'Course',
      scene: { version: SCENE_VERSION, parts: [] },
      tutorials: [gripper()],
      tutorialImages: [{ name: 'gripper.png', data: PNG }],
    }) as unknown as ProjectJSON

  it('round-trips as one document', () => {
    const back = validateProject(JSON.parse(serializeProject(project())))
    expect(back.ok && back.project.tutorials).toEqual([gripper()])
    expect(back.ok && back.project.tutorialImages).toEqual([{ name: 'gripper.png', data: PNG }])
  })

  it('refuses the document over a malformed tutorial, since dropping it would delete its file on the next save', () => {
    const bad = { ...JSON.parse(serializeProject(project())), tutorials: [{ ...gripper(), steps: [{ title: 'x' }] }] }
    const v = validateProject(bad)
    expect(!v.ok && v.errors.join()).toMatch(/tutorials\[0\]\.steps\[0\]\.text/)
  })

  it('is a file per tutorial and a file per picture in the folder, listed by the manifest', () => {
    const files = projectToFolderFiles(project())
    const manifest = JSON.parse(files.find((f) => f.path === PROJECT_MANIFEST)!.contents as string) as { version: number; tutorials?: string[] }
    expect(manifest.tutorials).toEqual(['tutorials/make-a-gripper.tutorial.json'])
    expect(manifest.version).toBe(PROJECT_VERSION)
    const file = JSON.parse(files.find((f) => f.path === 'tutorials/make-a-gripper.tutorial.json')!.contents as string) as Record<string, unknown>
    expect(file.format).toBe(1)
    expect(file).not.toHaveProperty('id') // the file's name is its id
    expect(files.find((f) => f.path === 'tutorials/images/gripper.png')!.contents).toBeInstanceOf(Uint8Array)
    expect(unreferencedProjectFiles(files)).toEqual([])

    const back = folderFilesToProject(files)
    expect(back.ok && back.project.tutorials).toEqual([gripper()])
    expect(back.ok && projectToFolderFiles(back.project)).toEqual(files)
  })

  it('reports what is wrong with a folder by path', () => {
    const files = projectToFolderFiles(project())
    const without = folderFilesToProject(files.filter((f) => !f.path.startsWith('tutorials/images/')))
    expect(!without.ok && without.errors.join()).toMatch(/picture "tutorials\/images\/gripper\.png" not found/)
    const moved = files.map((f) => (f.path === PROJECT_MANIFEST ? { ...f, contents: (f.contents as string).replace('tutorials/make-a-gripper.tutorial.json', 'tests/gripper.json') } : f.path.endsWith('.tutorial.json') ? { ...f, path: 'tests/gripper.json' } : f))
    const res = folderFilesToProject(moved)
    expect(!res.ok && res.errors.join()).toMatch(/not a tutorial file path/)
    expect(unreferencedProjectFiles([...files, { path: 'tutorials/extra.tutorial.json', contents: '{}' }])).toEqual(['tutorials/extra.tutorial.json'])
  })

  it('travels in a .oip, pictures as bytes', async () => {
    const back = await oipBytesToProject(await projectToOipBytes(project()))
    expect(back.ok && back.project.tutorials).toEqual([gripper()])
    expect(back.ok && back.project.tutorialImages).toEqual([{ name: 'gripper.png', data: PNG }])
  })

  it('reads the same files as bytes in the CLI folder walk', () => {
    expect(isBinaryProjectFile('tutorials/images/gripper.png')).toBe(true)
    expect(isBinaryProjectFile('tutorials/make-a-gripper.tutorial.json')).toBe(false)
    expect(isBinaryProjectFile('tutorials/images/drawing.svg')).toBe(false)
    // scripts/lib/projectFolderIo.cjs keeps a copy of the rule (plain Node cannot import this module)
    const reader = readFileSync(resolve(__dirname, '../../../scripts/lib/projectFolderIo.cjs'), 'utf8')
    expect(reader).toContain(String.raw`^tutorials\/images\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,79}\.(png|jpg|jpeg|webp|gif|mp4|webm)$`)
  })
})
