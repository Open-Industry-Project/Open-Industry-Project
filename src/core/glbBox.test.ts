import { describe, expect, it } from 'vitest'
import { drawnElsewhere, meshLinkBox, meshLinkNodeNames, nodeRefExtras, wholeSceneDoubles } from './glbBox'

// a GLB's JSON with three unit cubes: Body at x 0, Head at x 2 and, inside Head, Bit one further along x
const cube = { attributes: { POSITION: 0 } }
const json = {
  scene: 0,
  scenes: [{ nodes: [0, 1] }],
  nodes: [
    { name: 'Body', mesh: 0 },
    { name: 'Head', mesh: 0, translation: [2, 0, 0], children: [2] },
    { name: 'Bit', mesh: 0, translation: [1, 0, 0] },
  ],
  meshes: [{ primitives: [cube] }],
  accessors: [{ min: [0, 0, 0], max: [1, 1, 1] }],
}

const mesh = (keepNode?: string) => ({ shape: { kind: 'mesh', asset: 'm', ...(keepNode ? { keepNode } : {}) } })

describe('drawnElsewhere', () => {
  it('names the nodes other links of the asset keep, and none for a node ref', () => {
    const body = mesh()
    const head = mesh('Head')
    const bit = mesh('Bit')
    const links = [body, head, bit, { shape: { kind: 'mesh', asset: 'other', keepNode: 'Body' } }, { shape: { kind: 'frame' } }]
    expect(drawnElsewhere(links, body)).toEqual(['Head', 'Bit'])
    expect(drawnElsewhere(links, head)).toEqual(['Bit'])
    expect(drawnElsewhere(links, bit)).toEqual(['Head'])
    expect(drawnElsewhere(links, { shape: { kind: 'mesh', asset: 'm', node: 'Body' } })).toBeUndefined()
    expect(drawnElsewhere([body], body)).toBeUndefined()
  })
})

describe('meshLinkBox with drawnElsewhere', () => {
  it('leaves kept pieces out of the model, and a nested piece out of the piece around it', () => {
    expect(meshLinkBox(json, {})).toEqual({ min: [0, 0, 0], max: [4, 1, 1] })
    expect(meshLinkBox(json, { drawnElsewhere: ['Head'] })).toEqual({ min: [0, 0, 0], max: [1, 1, 1] })
    expect(meshLinkBox(json, { keepNode: 'Head', drawnElsewhere: ['Bit'] })).toEqual({ min: [2, 0, 0], max: [3, 1, 1] })
    // a piece kept around this one does not cut it
    expect(meshLinkBox(json, { keepNode: 'Bit', drawnElsewhere: ['Head'] })).toEqual({ min: [3, 0, 0], max: [4, 1, 1] })
  })
})

describe('meshLinkBox with keepNode and hideNodes', () => {
  it('takes a hidden node out of the kept piece', () => {
    expect(meshLinkBox(json, { keepNode: 'Head' })).toEqual({ min: [2, 0, 0], max: [4, 1, 1] })
    expect(meshLinkBox(json, { keepNode: 'Head', hideNodes: ['Bit'] })).toEqual({ min: [2, 0, 0], max: [3, 1, 1] })
  })
})

describe('KHR_node_visibility', () => {
  const hidden = { KHR_node_visibility: { visible: false } }
  const flag = (...names: string[]) => ({ ...json, nodes: json.nodes.map((n) => (names.includes(n.name) ? { ...n, extensions: hidden } : n)) })

  it('leaves a node marked not visible out of the box, with everything under it', () => {
    expect(meshLinkBox(flag('Bit'), {})).toEqual({ min: [0, 0, 0], max: [3, 1, 1] })
    expect(meshLinkBox(flag('Head'), {})).toEqual({ min: [0, 0, 0], max: [1, 1, 1] })
    expect(meshLinkBox(flag('Head'), { node: 'Head' })).toBeNull()
    expect(meshLinkBox(flag('Head'), { keepNode: 'Bit' })).toBeNull()
    expect(nodeRefExtras(flag('Bit'), { node: 'Head' })).toEqual([])
  })

  it('does not count it when a model is fitted to a height', () => {
    const tall = { ...json, nodes: json.nodes.map((n) => (n.name === 'Bit' ? { ...n, scale: [1, 9, 1], extensions: hidden } : n)) }
    expect(meshLinkBox(tall, { fitHeight: 2 })).toEqual({ min: [-3, 0, -1], max: [3, 2, 1] })
  })
})

describe('quantized positions', () => {
  // what a glTF compressor writes: normalized integers, with the node's scale giving the size back
  const quantized = (componentType: number, max: number[], min: number[], normalized = true) => ({
    ...json,
    nodes: [{ name: 'Body', mesh: 0, translation: [0, 1, 0], scale: [2, 2, 2] }],
    scenes: [{ nodes: [0] }],
    accessors: [{ componentType, normalized, min, max }],
  })

  it('are measured as the fractions they stand for, not as the stored integers', () => {
    const whole = { min: [-2, -1, 0], max: [2, 3, 2] }
    expect(meshLinkBox(quantized(5122, [32767, 32767, 32767], [-32767, -32767, 0]), {})).toEqual(whole)
    expect(meshLinkBox(quantized(5120, [127, 127, 127], [-128, -127, 0]), {})).toEqual(whole)
    expect(meshLinkBox(quantized(5123, [65535, 65535, 65535], [0, 0, 0]), {})).toEqual({ min: [0, 1, 0], max: [2, 3, 2] })
    expect(meshLinkBox(quantized(5121, [255, 255, 255], [0, 0, 0]), {})).toEqual({ min: [0, 1, 0], max: [2, 3, 2] })
  })

  it('stay as stored when the integers are not normalized', () => {
    expect(meshLinkBox(quantized(5122, [100, 50, 10], [0, 0, 0], false), {})).toEqual({ min: [0, 1, 0], max: [200, 101, 20] })
  })
})

describe('a node ref', () => {
  const node = (name: string) => ({ shape: { kind: 'mesh', asset: 'm', node: name } })

  it('draws the nodes under its own, in its own frame, less those another link names and those it hides', () => {
    // Head with its transform reset, and Bit one along x under it
    expect(meshLinkBox(json, { node: 'Head' })).toEqual({ min: [0, 0, 0], max: [2, 1, 1] })
    expect(meshLinkBox(json, { node: 'Head', hideNodes: ['Bit'] })).toEqual({ min: [0, 0, 0], max: [1, 1, 1] })
    const links = [node('Head'), node('Bit'), mesh('Body')]
    expect(drawnElsewhere(links, links[0]!)).toEqual(['Bit'])
    expect(meshLinkBox(json, { node: 'Head', drawnElsewhere: ['Bit'] })).toEqual({ min: [0, 0, 0], max: [1, 1, 1] })
  })

  it('names what it draws besides its own node, so an unwanted one can be hidden', () => {
    expect(nodeRefExtras(json, { node: 'Head' })).toEqual(['Bit'])
    expect(nodeRefExtras(json, { node: 'Head', hideNodes: ['Bit'] })).toEqual([])
    expect(nodeRefExtras(json, { node: 'Head', drawnElsewhere: ['Bit'] })).toEqual([])
    expect(nodeRefExtras(json, { keepNode: 'Head' })).toEqual([])
  })

  it('lists the nodes a link holds once carved, which is where a spinNodes name must be', () => {
    expect([...meshLinkNodeNames(json, {})]).toEqual(['Body', 'Head', 'Bit'])
    expect([...meshLinkNodeNames(json, { hideNodes: ['Head'] })]).toEqual(['Body'])
    expect([...meshLinkNodeNames(json, { keepNode: 'Head' })]).toEqual(['Head', 'Bit'])
    expect([...meshLinkNodeNames(json, { keepNode: 'Head', drawnElsewhere: ['Bit'] })]).toEqual(['Head'])
    expect([...meshLinkNodeNames(json, { node: 'Head', hideNodes: ['Bit'] })]).toEqual(['Head'])
  })

  it('names what a whole-scene link draws that a node link draws too', () => {
    // the whole model beside node links for Head and Bit: Head is met first, and Bit rides it
    expect(wholeSceneDoubles(json, {}, ['Head', 'Bit'])).toEqual(['Head'])
    expect(wholeSceneDoubles(json, { hideNodes: ['Head'] }, ['Head', 'Bit'])).toEqual([])
    expect(wholeSceneDoubles(json, { hideNodes: ['Bit'] }, ['Bit'])).toEqual([])
    // a piece kept from the model draws only what is inside it
    expect(wholeSceneDoubles(json, { keepNode: 'Body' }, ['Head'])).toEqual([])
    expect(wholeSceneDoubles(json, { keepNode: 'Head' }, ['Bit'])).toEqual(['Bit'])
    // a node link carves by its own rule
    expect(wholeSceneDoubles(json, { node: 'Head' }, ['Bit'])).toEqual([])
  })
})
