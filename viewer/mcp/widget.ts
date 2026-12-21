import { unpack } from '../codec'
import { displayMode, mountViewer, showError } from '../controls'
import { connectViewer } from './bridge'

async function start() {
  let player: Awaited<ReturnType<typeof mountViewer>> | undefined
  let pending: Parameters<NonNullable<typeof player>['show']>[0] | undefined
  const request = new AbortController()
  const host = await connectViewer({
    display: displayMode,
    show(options) {
      if (player) player.show(options)
      else pending = options
    },
    dispose() {
      request.abort()
      player?.dispose()
    },
  })
  const fallback = document.querySelector<HTMLAnchorElement>('#fallback')!
  const open = host.openLink
  if (open) fallback.onclick = async event => {
    event.preventDefault()
    const result = await open(fallback.href).catch(() => ({ isError: true }))
    if (result.isError) fallback.textContent = fallback.href
  }
  const url = document.querySelector<HTMLMetaElement>('meta[name="oip-recording"]')!.content
  const response = await fetch(url, { credentials: 'omit', signal: request.signal })
  if (!response.ok) throw Error('Recording unavailable (' + response.status + ')')
  const data = await unpack(await response.blob())
  if (request.signal.aborted) return
  player = await mountViewer(data, host)
  if (request.signal.aborted) player.dispose()
  else if (pending) player.show(pending)
}

start().catch(error => {
  if (error.name === 'AbortError') return
  showError(error)
  document.getElementById('fallback')!.hidden = false
})
