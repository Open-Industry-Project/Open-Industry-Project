import { captureScene } from '../../src/render/embedded/capture'
import { pack } from '../../viewer/codec'
import { embeddedDemo } from './embeddedDemo'

export async function capturePalletizer() {
  const { scene, frames, names, stats, camera } = await embeddedDemo()
  console.info('Palletizer simulation', JSON.stringify(stats))
  const capture = await captureScene(scene, frames)
  console.info('Captured', capture.frames.length, 'frames,', capture.textures.length, 'texture layers,',
    new Set(capture.partIds.filter(Boolean)).size, 'selectable parts')
  if (capture.frames.length < 2 || !capture.frames.slice(1).some(f => f.rows.length)) {
    throw Error('No moving instances in the capture')
  }
  return pack({ capture, names, camera, stats })
}
