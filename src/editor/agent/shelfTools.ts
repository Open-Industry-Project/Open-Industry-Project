// Desktop parts shelf helpers for get_catalog and manage_part_library (docs/parts-shelf.md, docs/agent-tools.md).

import { sameAsBuiltIn } from '../../core/builtInVersion'
import { forShelf, shelfFingerprint } from '../../core/parts/partShelf'
import { copyFromShelf, getShelfApi, putOnShelf, statusInProject } from '../parts/partShelf'
import { cardImage } from '../parts/shelfActions'
import { refreshShelf, shelfSnapshot } from '../parts/shelfListing'
import { AgentToolError, assertEditable, optBool, str, type AgentToolContext } from './toolKit'

async function readShelfNow() {
  if (!getShelfApi()) throw new AgentToolError('the parts shelf is in the desktop app only')
  await refreshShelf()
  const { listing, error } = shelfSnapshot()
  if (!listing) throw new AgentToolError(`the parts shelf could not be read${error ? `: ${error}` : ''}`)
  return listing
}

/** List parts on the desktop parts shelf with their status against this project. */
export async function readShelfListing(ctx: AgentToolContext) {
  const listing = await readShelfNow()
  const s = ctx.store.getState()
  return {
    folder: listing.root,
    parts: listing.parts.map((p) => ({
      id: p.id,
      status: statusInProject(s, p),
      shelfText: { name: p.name, ...(p.category ? { category: p.category } : {}) },
    })),
    ...(listing.problems.length > 0 ? { unreadable: listing.problems.map((p) => ({ folder: p.dir, error: p.message })) } : {}),
  }
}

export async function runInstallShelf(ctx: AgentToolContext, args: Record<string, unknown>) {
  assertEditable(ctx.store)
  const id = str(args, 'id')
  const listing = await readShelfNow()
  const shelfPart = listing.parts.find((p) => p.id === id)
  if (!shelfPart) throw new AgentToolError(`the parts shelf has no part ${id}: get_catalog({ external: "shelf" }) names what it holds`)
  const status = statusInProject(ctx.store.getState(), shelfPart)
  if (status === 'upToDate') return { id, status, note: "already in this project at the shelf's version" }
  if (status === 'sameIdDifferentPart') {
    throw new AgentToolError(`this project has a different part with the id ${id}; the user renames the project's one from its Catalog card (Rename ours…)`)
  }
  if (status !== 'notInProject' && !optBool(args, 'update')) {
    throw new AgentToolError(`${id} is in this project (${status}); pass update: true to replace it with the shelf's version (every placed copy changes)`)
  }
  copyFromShelf(ctx.store, shelfPart)
  return { id, status: 'upToDate', was: status }
}

export async function runPutOnShelf(ctx: AgentToolContext, args: Record<string, unknown>) {
  assertEditable(ctx.store)
  const id = str(args, 'id')
  const s = ctx.store.getState()
  const part = s.userPackages.find((p) => p.id === id)
  if (!part) throw new AgentToolError(`${id} is not one of this project's parts`)
  if (sameAsBuiltIn(part, s.bundledPackages.find((b) => b.id === id))) {
    throw new AgentToolError(`${id} is the app's built-in, unchanged: every project has it already`)
  }
  const listing = await readShelfNow()
  const onShelf = listing.parts.find((p) => p.id === id)
  if (onShelf && shelfFingerprint(onShelf) === shelfFingerprint(forShelf(part))) return { id, note: 'already on the shelf as it is in this project' }
  if (onShelf && statusInProject(s, onShelf) === 'sameIdDifferentPart') {
    throw new AgentToolError(`the shelf has a different part with the id ${id}; the user renames the project's one from its Catalog card (Rename ours…)`)
  }
  if (onShelf && !optBool(args, 'replace')) {
    throw new AgentToolError(`the shelf has another version of ${id}; pass replace: true to replace it for every project that updates from it`)
  }
  const failed = await putOnShelf(ctx.store, getShelfApi()!, part, await cardImage(part))
  if (failed !== '') throw new AgentToolError(failed)
  await refreshShelf()
  return { id, folder: listing.root, replaced: onShelf !== undefined }
}
