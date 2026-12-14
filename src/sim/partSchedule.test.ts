import { expect, it } from 'vitest'
import { PartTags } from './embeddedBehavior'
import { PartSchedule } from './partSchedule'
import { newSleepState } from './partSleep'
import { behaviorRecord } from './worldTypes'

function reader(key: string) {
  const b = behaviorRecord(1, [0, 0, 0], [1, 0, 0], null)
  const tags = new PartTags()
  tags.track(key)
  b.sleep = newSleepState(tags)
  b.sleep.idle = true
  b.sleep.usesSpeeds = false
  return b
}

it('visits only changed readers in attach order across word boundaries', () => {
  const s = new PartSchedule()
  const n = 96
  const begin = (tags: Record<string, boolean>) => s.begin(n, true, tags, undefined, undefined, 0, [])
  begin({})
  for (let i = 0; i < n; i++) s.park(reader(i === 31 || i === 95 ? 'B' : i === 32 ? 'A' : 'C'), i)
  begin({ Other: true })
  expect(s.next(0)).toBeGreaterThanOrEqual(n)
  begin({ A: true, B: true })
  expect(s.next(0)).toBe(31)
  expect(s.next(32)).toBe(32)
  expect(s.next(33)).toBe(95)
  expect(s.next(96)).toBeGreaterThanOrEqual(n)
  s.reset()
  for (let i = 0; i < n; i++) expect(s.next(i)).toBe(i)
})

it('wakes speed readers separately and resets on sensing or ownership changes', () => {
  const s = new PartSchedule()
  const speed = reader('Run')
  speed.sleep!.usesSpeeds = true
  const plain = reader('Run')
  const tags = {}
  s.begin(2, true, tags, undefined, undefined, 1, [])
  s.park(plain, 0)
  s.park(speed, 1)
  const speeds = { belt: 1 }
  s.begin(2, true, tags, undefined, speeds, 1, [])
  expect(s.next(0)).toBe(1)
  s.begin(2, true, tags, undefined, speeds, 2, [])
  expect(s.next(0)).toBe(0)
  s.park(plain, 0)
  s.begin(2, true, tags, { Run: true }, speeds, 2, [])
  expect(s.next(0)).toBe(0)
})
