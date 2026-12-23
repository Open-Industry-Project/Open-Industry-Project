import { expect, it } from 'vitest'
import { oippartBytesToFolder, partToOippartBytes } from './partArchive'
import { partFingerprint } from './partOrigin'
import { PACKAGE_FORMAT, type PartPackage } from './partPackage'
import { validatePartPackage } from './partValidate'

const PART: PartPackage = {
  format: PACKAGE_FORMAT, id: 'acme.deck', name: 'Deck', params: {}, behavior: 'definePart({step(){}})',
  geometry: { kind: 'rig', links: [{ name: 'deck', shape: { kind: 'box', size: [1, 0.1, 1] }, offset: [0, -0.05, 0] }], joints: [] },
}
const credited: PartPackage = { ...PART, credit: { by: 'jdoe', library: 'Acme parts' } }

it('is not part of what the part is', () => {
  expect(partFingerprint(credited)).toBe(partFingerprint(PART))
})

it('travels in the part file, and a malformed one is refused', async () => {
  const folder = await oippartBytesToFolder(await partToOippartBytes(credited))
  if ('error' in folder) throw new Error(folder.error)
  expect(JSON.parse(folder.manifestJson).credit).toEqual({ by: 'jdoe', library: 'Acme parts' })
  expect(validatePartPackage(credited)).toEqual([])
  for (const credit of [{ by: 'jdoe' }, { library: 'x', url: 'javascript:alert(1)' }])
    expect(validatePartPackage({ ...PART, credit } as unknown as PartPackage).map((p) => p.field)).toEqual(['credit'])
})
