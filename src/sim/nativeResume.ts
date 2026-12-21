import { RecordDecoder } from './frameDecode'
import type { NativeResume } from './protocol'
import type { RunLog } from './runLog'

/** Transfer retains a single decoded controller image. Only an active
 * recorder needs to keep the completed inputs after their step. */
export function* resumeInputs(rows: NativeResume['inputs']): Generator<RunLog['inputs'][number]> {
  const images = new RecordDecoder<number | boolean | string>()
  for (const row of rows) {
    const { input, step, tagPatch } = row
    if (input.type !== 'setTags') {
      yield row
      continue
    }
    if (tagPatch && !images.value) throw Error('Missing controller image during transfer')
    const tags = images.accept(tagPatch ? undefined : input.tags, tagPatch === true ? undefined : tagPatch, tagPatch === true)!
    yield tagPatch ? { step, input: { ...input, tags } } : row
  }
}
