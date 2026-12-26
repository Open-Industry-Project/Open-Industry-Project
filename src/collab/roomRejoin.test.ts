import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { rejoinWhenDropped } from './roomRejoin'

// @unlocked-realm: fake timers replace globals
beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

/** a provider whose socket closes when told to, as the library's does: status first, then the close event */
function room() {
  const on: Record<string, (() => void)[]> = {}
  const emit = (event: string): void => on[event]?.forEach((cb) => cb())
  const socket = { status: 'connected', connects: 0, connect: () => { socket.connects++; socket.status = 'connected' }, disconnect: () => {} }
  const closed = (): void => { socket.status = 'disconnected'; emit('close') }
  rejoinWhenDropped({ configuration: { websocketProvider: socket }, on: (event, cb) => (on[event] ??= []).push(cb) })
  return { socket, emit, closed, drop: () => { emit('close'); closed() } }
}

it('a client dropped from the room with its socket open joins again', () => {
  const { socket, emit, closed } = room()
  emit('close')
  vi.advanceTimersByTime(60_000)
  expect(socket.connects).toBe(0) // the socket has not closed yet, and connecting now would do nothing
  closed()
  vi.advanceTimersByTime(1000)
  expect(socket.connects).toBe(1)
})

it('a lost connection is left to the library', () => {
  const { socket, closed } = room()
  closed()
  vi.advanceTimersByTime(60_000)
  expect(socket.connects).toBe(0)
})

it('one refused each time it joins asks less often, up to every 30 s', () => {
  const { socket, drop } = room()
  for (const wait of [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]) {
    const before = socket.connects
    drop()
    vi.advanceTimersByTime(wait - 1)
    expect(socket.connects).toBe(before)
    vi.advanceTimersByTime(1)
    expect(socket.connects).toBe(before + 1)
  }
  // settled for a while, it starts over
  vi.advanceTimersByTime(61_000)
  const before = socket.connects
  drop()
  vi.advanceTimersByTime(1000)
  expect(socket.connects).toBe(before + 1)
})

it('a room that was left is not joined again', () => {
  const { socket, emit, drop } = room()
  drop()
  emit('destroy')
  vi.advanceTimersByTime(60_000)
  expect(socket.connects).toBe(0)
})
