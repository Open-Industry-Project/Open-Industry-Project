import { expect, it } from 'vitest'
import { bytesToBase64 } from '../../core/parts/partAssets'
import { inspectGlb } from './glbInspect'

it('lists the nodes a model draws, not those KHR_node_visibility hides', () => {
  const json = JSON.stringify({
    nodes: [
      { name: 'Frame', mesh: 0 },
      { name: 'Colliders', children: [2], extensions: { KHR_node_visibility: { visible: false } } },
      { name: 'Box', mesh: 0 },
      { name: 'Belt', mesh: 0, extensions: { KHR_node_visibility: { visible: true } } },
    ],
  })
  const text = new TextEncoder().encode(json.padEnd(Math.ceil(json.length / 4) * 4))
  const file = new Uint8Array(20 + text.length)
  const view = new DataView(file.buffer)
  view.setUint32(0, 0x46546c67, true)
  view.setUint32(4, 2, true)
  view.setUint32(8, file.length, true)
  view.setUint32(12, text.length, true)
  view.setUint32(16, 0x4e4f534a, true)
  file.set(text, 20)
  expect(inspectGlb(bytesToBase64(file)).nodes).toEqual(['Frame', 'Belt'])
})
