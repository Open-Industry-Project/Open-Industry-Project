import type { PartPackage } from '../core/parts/partPackage'
import type { PartType } from '../core/types'
import { whenScenePainted } from './renderReady'

export interface Thumbnails {
  getPartThumbnails(): Promise<Map<PartType, string>>
  renderPackageThumbnails(pkgs: readonly PartPackage[]): Promise<Map<string, string>>
}

let provider: Thumbnails | undefined

export function installThumbnails(source: Thumbnails) {
  provider = source
  return () => { if (provider === source) provider = undefined }
}

export async function getPartThumbnails() {
  if (typeof document !== 'undefined') await whenScenePainted()
  return provider?.getPartThumbnails() ?? new Map<PartType, string>()
}

export async function renderPackageThumbnails(pkgs: readonly PartPackage[]) {
  // A headless shelf request has no viewport to signal first paint.
  if (typeof document !== 'undefined') await whenScenePainted()
  return provider?.renderPackageThumbnails(pkgs) ?? new Map<string, string>()
}
