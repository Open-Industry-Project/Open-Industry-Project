// A link that opens a project file: `/app/?open=<address of a .oip>`. The app downloads the file and imports it as
// File > Import Project would, so it opens as a project of the visitor's own and the one they had open is kept.
//
// The link is web input: anyone can write one, to any address. So the visitor is asked first, with the host the file
// comes from named, and nothing is downloaded before they agree. A project carries part code, so as with a shared
// project none is opened where the part sandbox is off. The file's host has to allow the download (CORS): a host that
// does not is said so, and the file can still be downloaded and imported by hand.

import { partSandboxActive } from '../../core/parts/partSandbox'
import type { EditorStore } from '../store/store'
import { supportsDocumentLibrary } from './documentStore'
import { importProjectFile } from './importProjectFile'

/** the address bar's parameter that names the file. main.tsx reads it by this name before it loads this module. */
export const OPEN_LINK_PARAM = 'open'

/** past this a linked file is refused: the largest shipped demo project is a small part of it */
export const MAX_LINKED_PROJECT_BYTES = 64 * 1024 * 1024

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * The address a link names, if it is one the app downloads from: https, the app's own origin, or http on this
 * computer. An address with a user name in it is refused, since `https://known.example@other.example/` reads as the
 * first host and goes to the second. `raw` may be relative to the app.
 */
export function linkedProjectUrl(raw: string, appUrl: string): URL | null {
  let url: URL
  try {
    url = new URL(raw, appUrl)
  } catch {
    return null
  }
  if (url.username !== '' || url.password !== '') return null
  // a blob: address has the origin of the page that made it, so the scheme is checked before the origin
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (url.origin === new URL(appUrl).origin) return url
  if (url.protocol === 'https:') return url
  if (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname)) return url
  return null
}

/** The file name a linked address ends in, for the import to name the project by. */
export function linkedProjectName(url: URL): string {
  const last = url.pathname.split('/').filter((s) => s !== '').pop() ?? ''
  let name = last
  try {
    name = decodeURIComponent(last)
  } catch {
    // a stray % in the path: the name as written
  }
  return name === '' ? 'project.oip' : name
}

/** Take the address bar's `?open=` away, so a reload is an ordinary one and not a second download. */
export function forgetOpenParam(): void {
  const url = new URL(location.href)
  url.searchParams.delete(OPEN_LINK_PARAM)
  history.replaceState(history.state, '', url.pathname + url.search + url.hash)
}

/** The file at `url`, read up to the limit. Throws with what went wrong, said for the visitor. */
async function download(url: URL): Promise<Uint8Array> {
  let response: Response
  try {
    // no cookies and no referrer: the host learns only that the file was asked for
    response = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' })
  } catch {
    throw new Error(`${url.host} did not let this page download the file, or could not be reached. Download the file yourself and open it with Project > Import Project.`)
  }
  if (!response.ok) throw new Error(`${url.host} answered ${response.status} for that file.`)
  const tooBig = new Error(`The file is larger than ${MAX_LINKED_PROJECT_BYTES / 1048576} MB, so it was not opened.`)
  if (Number(response.headers.get('content-length') ?? 0) > MAX_LINKED_PROJECT_BYTES) throw tooBig
  if (!response.body) return new Uint8Array(await response.arrayBuffer())
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > MAX_LINKED_PROJECT_BYTES) {
      await reader.cancel().catch(() => undefined)
      throw tooBig
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(size)
  let at = 0
  for (const chunk of chunks) {
    bytes.set(chunk, at)
    at += chunk.length
  }
  return bytes
}

/**
 * Open the project a link named. Call it once the editor has booted: the import files the project that is open
 * first. `raw` is the parameter as written.
 */
export async function openLinkedProject(store: EditorStore, raw: string): Promise<void> {
  const url = linkedProjectUrl(raw, location.href)
  if (!url) {
    store.showSaveNotice('Link not opened', 'This link names a project file at an address the app does not download from. It has to be an https address.', undefined, { stay: true })
    return
  }
  if (!partSandboxActive()) {
    store.showSaveNotice(
      'Linked projects do not open here',
      "Other people's parts run in a sandbox, which could not start in this browser. Update the browser or use another one.",
      undefined,
      { stay: true },
    )
    return
  }
  const name = linkedProjectName(url)
  const kept = supportsDocumentLibrary() ? 'The project you have open now is kept under Projects.' : 'It replaces the project you have open now. Export that first to keep it.'
  const ask =
    `Open "${name}" from ${url.host}?\n\n` +
    `${url.href.length > 300 ? `${url.href.slice(0, 300)}...` : url.href}\n\n` +
    `It is downloaded and opens as a new project of your own. ${kept}\n\n` +
    'Only continue if you trust who sent you this link: a project can carry part code.'
  if (!confirm(ask)) return
  store.showSaveNotice('Downloading the project', `From ${url.host}.`, undefined, { stay: true })
  let bytes: Uint8Array
  try {
    bytes = await download(url)
  } catch (e) {
    store.showSaveNotice('The project was not opened', e instanceof Error ? e.message : String(e), undefined, { stay: true })
    return
  }
  store.dismissSaveNotice()
  // the visitor has been asked, with more said than the import's own question
  await importProjectFile(store, null, bytes, name, { asked: true })
}
