// The server can drop a client from a room and leave its socket open: it does that to one whose message it refuses.
// The provider library only reconnects when the socket closes, so without this the tab would say it is connected
// while no edit leaves or reaches it. Here such a drop is treated as a lost connection: the socket is closed and
// opened again, and the document, the presence and the run are sent anew as after any other reconnect.

const FIRST_WAIT_MS = 1000
const LONGEST_WAIT_MS = 30_000
/** in the room this long, the next drop waits the shortest time again */
const SETTLED_MS = 60_000

interface Socket {
  readonly status: string
  connect(): unknown
  disconnect(): void
}

/** What of the Hocuspocus provider this uses. */
export interface RejoinProvider {
  readonly configuration: { readonly websocketProvider: Socket }
  on(event: 'close' | 'destroy', cb: () => void): unknown
}

export function rejoinWhenDropped(provider: RejoinProvider, now: () => number = () => Date.now()): void {
  const socket = provider.configuration.websocketProvider
  let wait = FIRST_WAIT_MS
  let joinedAt = -Infinity
  let leaving = false
  let timer: ReturnType<typeof setTimeout> | undefined
  provider.on('close', () => {
    if (socket.status === 'connected') {
      // dropped from the room with the socket still open
      if (leaving) return
      leaving = true
      socket.disconnect()
    } else if (leaving) {
      // Now the socket is closed too. Connecting any earlier does nothing, since the library still counts it as open.
      leaving = false
      // a client refused each time it joins asks less and less often
      wait = now() - joinedAt > SETTLED_MS ? FIRST_WAIT_MS : Math.min(wait * 2, LONGEST_WAIT_MS)
      clearTimeout(timer)
      timer = setTimeout(() => {
        joinedAt = now()
        void socket.connect()
      }, wait)
    }
    // any other closed socket is the library's own to open again
  })
  provider.on('destroy', () => clearTimeout(timer))
}
