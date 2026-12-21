import { decodeGlb } from './glb'
import type { Model } from './model'

export interface ModelResult { id: number; model?: Model; error?: string }
const worker = globalThis as unknown as {
  onmessage: (event: MessageEvent<{ id: number; data: Uint8Array }>) => void
  postMessage(msg: ModelResult, transfer?: Transferable[]): void
}

worker.onmessage = ({ data: { id, data } }) => {
  void decodeGlb(data).then(model => {
    const transfer: Transferable[] = model.images.map(image => image.bytes.buffer)
    for (const meshes of model.meshes) for (const { mesh } of meshes) transfer.push(mesh.vertices.buffer, mesh.indices.buffer)
    worker.postMessage({ id, model }, transfer)
  }).catch(e => worker.postMessage({ id, error: String(e) }))
}
