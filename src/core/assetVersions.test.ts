import { describe, expect, it } from 'vitest'
import { versionedAssetUrl } from './assetVersions'

const TABLE = { '/models/Box.glb': '1a2b3c4d5e', '/thumbnails/pkg/oip_box.webp': 'ffeeddccbb' }

describe('versionedAssetUrl', () => {
  it('appends the content version of an asset the build versioned', () => {
    expect(versionedAssetUrl('/models/Box.glb', TABLE)).toBe('/models/Box.glb?v=1a2b3c4d5e')
    expect(versionedAssetUrl('/thumbnails/pkg/oip_box.webp', TABLE)).toBe('/thumbnails/pkg/oip_box.webp?v=ffeeddccbb')
  })

  it('passes everything else through unchanged', () => {
    for (const url of [
      '/models/NotShipped.glb', // a path the build had no file for
      '/models/Box.glb?v=old', // already carries a query
      'models/Box.glb', // not root-relative
      'https://example.com/models/Box.glb',
      'data:image/webp;base64,AAAA',
      'blob:https://example.com/1234',
      'toString', // an Object.prototype name is not a table entry
    ]) {
      expect(versionedAssetUrl(url, TABLE)).toBe(url)
    }
  })

  it('is the identity outside a production build (no table: dev, these tests, the node CLIs)', () => {
    expect(versionedAssetUrl('/models/Box.glb')).toBe('/models/Box.glb')
  })
})
