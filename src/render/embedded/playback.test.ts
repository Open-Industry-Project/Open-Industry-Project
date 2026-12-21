import { expect, it } from 'vitest'
import { fromTRS } from '../../core/geometry/affine'
import type { CaptureFrame } from './format'
import { createPlayback } from './playback'
import { replayPixelRatio } from './quality'

function pose(x: number, visible = true, angle = 0) {
  const model = fromTRS([x, 1, 2], [0, Math.sin(angle / 2), 0, Math.cos(angle / 2)], [-2, 3, 4])
  return [...model, 1, 0, 0, Number(visible)]
}

function sample(time: number, ...changes: [number, number[], number?][]): CaptureFrame {
  return {
    time, rows: Uint32Array.from(changes, ([row]) => row),
    poses: Float32Array.from(changes.flatMap(([, p]) => p)),
    materials: Uint32Array.from(changes.flatMap(([, , value]) => [0, 0, value ?? 8, 0])),
    rollers: Uint32Array.of(time + 1),
  }
}

function player(...frames: CaptureFrame[]) {
  const positions = new Map<number, number[]>()
  const materials: number[][] = []
  const rollers: number[] = []
  const times: number[] = []
  const advance = createPlayback(frames, 8, {
    update(rows, values) {
      rows.forEach((row, i) => {
        if (i) expect(row).toBeGreaterThan(rows[i - 1]!)
        positions.set(row, Array.from(values.subarray(20 * i, 20 * (i + 1))))
      })
    },
    materials(rows, words) {
      rows.forEach((row, i) => materials.push([row, words[i * 4 + 2]!]))
    },
    rollers(words) { rollers.push(words[0]!) },
    set_motion_time(seconds) { times.push(seconds) },
  })
  return { advance, positions, materials, rollers, times }
}

it('interpolates the short turn across 180 degrees while retaining scale and reflection', () => {
  const angle = 170 * Math.PI / 180
  const p = player(sample(0, [1, pose(0, true, angle)]), sample(1, [1, pose(2, true, -angle)]))
  p.advance(0.5)
  pose(1, true, Math.PI).forEach((v, i) => expect(p.positions.get(1)![i]).toBeCloseTo(v, 5))
  p.advance(1)
  expect(p.positions.get(1)).toEqual(Array.from(Float32Array.from(pose(2, true, -angle))))
  expect(p.materials).toEqual([[1, 8]])
  expect(p.times).toEqual([0.5, 1])
})

it('restores sparse rows after partial and backward seeks without blending material or visibility changes', () => {
  const p = player(
    sample(0, [0, pose(0)], [3, pose(9, false)], [7, pose(5)]),
    sample(1, [7, pose(6)]),
    sample(2, [0, pose(4), 9], [3, pose(2)], [7, pose(0, false)]),
    sample(3, [3, pose(6)]),
  )
  p.advance(1.25)
  expect(p.positions.get(0)).toEqual(pose(1))
  expect(p.positions.get(3)).toEqual(pose(9, false))
  expect(p.positions.get(7)).toEqual(pose(6))
  p.advance(1.75)
  expect(p.positions.get(0)).toEqual(pose(3))
  p.advance(1)
  expect(p.positions.get(0)).toEqual(pose(0))
  expect(p.materials).toEqual([[0, 8], [3, 8], [7, 8]])
  p.advance(2.5)
  expect(p.positions.get(3)).toEqual(pose(4))
  expect(p.positions.get(7)).toEqual(pose(0, false))
  expect(p.materials.at(-1)).toEqual([0, 9])
  p.advance(0)
  expect(p.positions.get(3)).toEqual(pose(9, false))
  expect(p.materials.at(-1)).toEqual([0, 8])
  expect(p.rollers).toEqual([2, 3, 1])
  p.advance(3)
  expect(p.positions.get(3)).toEqual(pose(6))
  expect(p.rollers.at(-1)).toBe(4)
})

it('keeps small replays sharp and bounds the full-screen drawing buffer', () => {
  expect(replayPixelRatio(1024, 560, 1)).toBe(1)
  expect(replayPixelRatio(320, 480, 3)).toBeGreaterThan(1)
  const ratio = replayPixelRatio(1920, 1080, 2)
  expect(1920 * 1080 * ratio ** 2).toBeLessThanOrEqual(1280 * 800 + 1)
})
