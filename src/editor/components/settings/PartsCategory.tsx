import type { ReactElement } from 'react'
import { getShelfApi } from '../../parts/partShelf'
import { refreshShelf, useShelf } from '../../parts/shelfListing'
import { defineMessages, t } from '../../../core/i18n'
import { Group, Row } from './shared'

const M = defineMessages('settings', {
  partsShelf: 'Parts shelf',
  shelfFolder: 'Folder',
  shelfFolderHint: 'parts kept outside any project, for every project to place and update from. A shared drive or a git repository lets a team work from one set.',
  shelfNotRead: 'not read yet',
  showFolder: 'Show folder',
  changeFolder: 'Change folder…',
})

/**
 * Where the parts shelf is (docs/parts-shelf.md), and the way to change it. Desktop only: the browser has no shelf.
 * A shelf folder that cannot be read is said above the Catalog's cards, where its parts would be missing.
 */
export function PartsCategory(): ReactElement | null {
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
