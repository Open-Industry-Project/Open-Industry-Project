import { useEffect, useState } from 'react'
import type { ReactElement } from 'react'
import {
  addedLibraryUrls,
  LIBRARIES_CHANGED,
  OFFICIAL_PART_LIBRARIES,
  officialLibrariesOff,
  setLibraryUrls,
  setOfficialLibraryOn,
} from '../../parts/partLibraryUrls'
import { getShelfApi } from '../../parts/partShelf'
import { refreshShelf, useShelf } from '../../parts/shelfListing'
import { defineMessages, t } from '../../../core/i18n'
import { Group, keepKeys, Row, SM, Switch } from './shared'

const M = defineMessages('settings', {
  partLibraries: 'Part libraries',
  officialLibraries: 'Official libraries',
  noneYet: 'none published yet',
  officialLibrary: 'official library',
  addLibrary: 'Add a library',
  addLibraryHint: "another publisher's library or a mirror: the address of its index.json",
  addLibraryHintShelf: "another publisher's library or a mirror: the address of its index.json. A team shares its own parts on the parts shelf, below.",
  reading: 'Reading…',
  add: 'Add',
  partsShelf: 'Parts shelf',
  shelfFolder: 'Folder',
  shelfFolderHint: 'parts kept outside any project, for every project to place and update from. A shared drive or a git repository lets a team work from one set.',
  shelfNotRead: 'not read yet',
  showFolder: 'Show folder',
  changeFolder: 'Change folder…',
})

/** A library as a row label: its folder (`oip.structure` for `.../oip.structure/index.json`) and host. */
function libraryLabel(url: string): string {
  try {
    const u = new URL(url)
    const parts = u.pathname.split('/').filter(Boolean)
    const folder = parts.length > 1 ? parts[parts.length - 2] : parts[0]
    return folder ? `${folder} (${u.host})` : u.host
  } catch {
    return url
  }
}

/**
 * The part libraries the Catalog's Libraries tab reads (docs/part-libraries.md): the project's official ones, each of
 * which can be switched off, and the viewer's own (another publisher's library, a self-hosted mirror). A library is
 * read before it is added, so a wrong address or a host without CORS is said here rather than saved.
 */
function PartLibrariesGroup(): ReactElement {
  const [, setRev] = useState(0)
  useEffect(() => {
    const bump = (): void => setRev((r) => r + 1)
    window.addEventListener(LIBRARIES_CHANGED, bump)
    return () => window.removeEventListener(LIBRARIES_CHANGED, bump)
  }, [])
  const official = OFFICIAL_PART_LIBRARIES
  const off = new Set(officialLibrariesOff())
  const added = addedLibraryUrls()
  const [draft, setDraft] = useState('')
  const [status, setStatus] = useState<{ busy: boolean; error: string }>({ busy: false, error: '' })
  const add = async (): Promise<void> => {
    setStatus({ busy: true, error: '' })
    const { addLibrary } = await import('../../parts/partLibraries')
    const refused = await addLibrary(draft)
    if (refused === null) setDraft('')
    setStatus({ busy: false, error: refused ?? '' })
  }
  return (
    <Group title={t(M.partLibraries)} testId="settings-part-libraries">
      {official.length === 0 ? (
        <Row label={t(M.officialLibraries)} hint={t(M.noneYet)}>
          <span />
        </Row>
      ) : (
        official.map((url) => (
          <Row key={url} label={libraryLabel(url)} hint={t(M.officialLibrary)}>
            <Switch testId="setting-official-library" checked={!off.has(url)} onChange={(on) => setOfficialLibraryOn(url, on)} />
          </Row>
        ))
      )}
      {added.map((url) => (
        <Row key={url} label={libraryLabel(url)} hint={url}>
          <button type="button" className="setting-button" data-testid="setting-remove-library" onClick={() => setLibraryUrls(added.filter((u) => u !== url))}>
            {t(SM.remove)}
          </button>
        </Row>
      ))}
      <Row label={t(M.addLibrary)} hint={status.error || t(getShelfApi() ? M.addLibraryHintShelf : M.addLibraryHint)}>
        <span className="setting-control-pair">
          <input
            className="setting-input"
            data-testid="setting-library-url"
            type="url"
            // i18n-ok: an example address, not prose
            placeholder="https://.../index.json"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              keepKeys(e)
              if (e.key === 'Enter') void add()
            }}
          />
          <button type="button" className="setting-button" data-testid="setting-add-library" disabled={status.busy || draft.trim() === ''} onClick={() => void add()}>
            {t(status.busy ? M.reading : M.add)}
          </button>
        </span>
      </Row>
    </Group>
  )
}

/**
 * Where the parts shelf is (docs/parts-shelf.md), and the way to change it. Desktop only: the browser has no shelf.
 * A shelf folder that cannot be read is said above the Catalog's cards, where its parts would be missing.
 */
function PartsShelfGroup(): ReactElement | null {
  const shelf = useShelf()
  const api = getShelfApi()
  if (!shelf || !api) return null
  return (
    <Group title={t(M.partsShelf)} testId="settings-parts-shelf">
      <Row label={t(M.shelfFolder)} hint={t(M.shelfFolderHint)}>
        <span className="setting-control-pair">
          <span className="setting-path" data-testid="setting-shelf-path" title={shelf.listing?.root ?? ''}>
            {shelf.listing?.root ?? t(M.shelfNotRead)}
          </span>
          <button type="button" className="setting-button" onClick={() => void api.reveal()}>
            {t(M.showFolder)}
          </button>
          <button
            type="button"
            className="setting-button"
            data-testid="setting-shelf-change"
            onClick={() =>
              void api
                .pickFolder()
                .then((scan) => {
                  if (scan) void refreshShelf()
                })
                .catch((e: unknown) => console.warn('[oip] choosing the shelf folder failed', e))
            }
          >
            {t(M.changeFolder)}
          </button>
        </span>
      </Row>
    </Group>
  )
}

export function PartsCategory(): ReactElement {
  return (
    <>
      <PartLibrariesGroup />
      <PartsShelfGroup />
    </>
  )
}
