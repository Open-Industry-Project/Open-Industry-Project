/** Each process belongs to one worker session. Closing an old session cannot stop a newer one. */
export function nativePipe(token: string, channel: 'program' | 'replay') {
  const pipe = new Worker(new URL('./native.worker.ts', import.meta.url), { type: 'module', name: 'native-' + channel })
  let id = crypto.randomUUID()
  pipe.addEventListener('message', e => {
    if (e.data?.type !== 'nativeSession') return
    e.stopImmediatePropagation()
    id = e.data.id
  })
  const root = '/__native/' + token + '/' + channel + '/'
  pipe.postMessage({ type: 'connect', root, id })
  const stop = pipe.terminate.bind(pipe)
  const onHide = (e: Event) => {
    if (!('persisted' in e && e.persisted)) pipe.terminate()
  }
  globalThis.addEventListener('pagehide', onHide)
  Object.defineProperty(pipe, 'terminate', { value: () => {
    globalThis.removeEventListener('pagehide', onHide)
    stop()
    void fetch(root + 'close/' + id, { method: 'POST', keepalive: true, mode: 'same-origin' }).catch(() => {})
  } })
  return pipe
}
