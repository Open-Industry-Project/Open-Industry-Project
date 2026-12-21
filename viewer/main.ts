import { unpack } from './codec'
import { mountViewer, showError } from './controls'

async function start() {
  const data = document.getElementById('data')!
  const source = data.textContent!
  data.remove()
  const chunks: Uint8Array<ArrayBuffer>[] = []
  for (let at = 0; at < source.length; at += 65536) {
    const text = atob(source.slice(at, at + 65536))
    const chunk = new Uint8Array(text.length)
    for (let i = 0; i < text.length; i++) chunk[i] = text.charCodeAt(i)
    chunks.push(chunk)
  }
  await mountViewer(await unpack(new Blob(chunks)))
}

start().catch(showError)
