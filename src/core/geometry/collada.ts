// Static COLLADA geometry in the robot link frame; parsing runs in Rust (engine/model-import/src/collada.rs).
import { rustReadCollada } from './modelImportKernel'
import type { FileMesh } from './robotMeshes'

export function readCollada(text: string): FileMesh[] {
  return rustReadCollada(text)
}
