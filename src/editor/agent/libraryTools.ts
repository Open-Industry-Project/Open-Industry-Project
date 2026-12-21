// External part libraries, desktop parts shelf and built-in updates (docs/part-libraries.md, docs/agent-tools.md).

import { builtInChangedSince, editedSinceCopied } from '../../core/builtInVersion'
import { libraryCredit, libraryStatus, offeredVersion } from '../../core/parts/partLibrary'
import { downloadVersion, installFromLibrary, readLibrary } from '../parts/partLibraries'
import { libraryUrls } from '../parts/partLibraryUrls'
import { runInstallShelf, runPutOnShelf } from './shelfTools'
import { AgentToolError, assertEditable, optBool, optStr, str, type AgentTool, type AgentToolContext } from './toolKit'

/** List parts offered by configured remote/local part libraries with status against this project. */
export async function readLibraryListing(ctx: AgentToolContext) {
  const s = ctx.store.getState()
  const urls = libraryUrls()
  if (urls.length === 0) return { libraries: [], note: 'no part library is configured: the user adds one in Settings > Parts > Part libraries' }
  const libraries = []
  for (const listing of await Promise.all(urls.map((u) => readLibrary(u)))) {
    if (!listing.index) {
      libraries.push({ url: listing.url, error: listing.error })
      continue
    }
    libraries.push({
      url: listing.url,
      id: listing.index.id,
      official: listing.firstParty,
      licence: listing.index.licence,
      parts: listing.index.parts.map((part) => {
        const { version, newer } = offeredVersion(part)
        const mine = s.userPackages.find((p) => p.id === part.id)
        return {
          id: part.id,
          status: version ? libraryStatus(mine, version, listing.firstParty) : 'needsNewerApp',
          ...(newer ? { newerNeedsSdkLevel: newer.sdk } : {}),
          publisherText: { name: part.name, ...(part.category ? { category: part.category } : {}), ...(part.description ? { description: part.description } : {}) },
        }
      }),
    })
  }
  return { libraries }
}

export const managePartLibrary: AgentTool = {
  name: 'manage_part_library',
  description:
    'Install or sync project parts (not an undo step). Actions: install_library (id, library?, update?), install_shelf (id, update?), ' +
    'put_on_shelf (id, replace?), update_from_app (ids?, discardEdits?). List available parts with get_catalog({ external }).',
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['install_library', 'install_shelf', 'put_on_shelf', 'update_from_app'] },
      id: { type: 'string', description: 'part id' },
      ids: { type: 'array', items: { type: 'string' }, description: 'update_from_app: specific part ids (default: all outdated built-ins)' },
      library: { type: 'string', description: 'install_library: index URL when two libraries list the same id' },
      update: { type: 'boolean', description: 'install_library / install_shelf: replace an existing copy in this project' },
      replace: { type: 'boolean', description: 'put_on_shelf: overwrite a different version on the shelf' },
      discardEdits: { type: 'boolean', description: 'update_from_app: also overwrite locally edited built-in copies' },
    },
    required: ['action'],
    additionalProperties: false,
  },
  run: async (ctx, args) => {
    assertEditable(ctx.store)
    const action = str(args, 'action')
    if (action === 'install_shelf') return runInstallShelf(ctx, args)
    if (action === 'put_on_shelf') return runPutOnShelf(ctx, args)
    if (action === 'install_library') {
      const id = str(args, 'id')
      const only = optStr(args, 'library')
      const urls = libraryUrls().filter((u) => only === undefined || u === only)
      for (const listing of await Promise.all(urls.map((u) => readLibrary(u)))) {
        const part = listing.index?.parts.find((p) => p.id === id)
        if (!part) continue
        const { version } = offeredVersion(part)
        if (!version) throw new AgentToolError(`${id} needs a newer version of the app than this one`)
        const mine = ctx.store.getState().userPackages.find((p) => p.id === id)
        const status = libraryStatus(mine, version, listing.firstParty)
        if (status === 'upToDate') return { id, status, note: "already in this project at the library's version" }
        if (status === 'sameIdDifferentPart') throw new AgentToolError(`this project has a different part with the id ${id}; it cannot be replaced from the library`)
        if (status !== 'notInProject' && !optBool(args, 'update')) {
          throw new AgentToolError(`${id} is in this project (${status}); pass update: true to replace it with the library's version (every placed copy changes)`)
        }
        const got = await downloadVersion(listing.url, id, version)
        if ('error' in got) throw new AgentToolError(`${id} could not be downloaded: ${got.error}`)
        installFromLibrary(ctx.store, got.pkg, libraryCredit(listing.index!, part, listing.firstParty, listing.signed === true))
        return { id, status: 'upToDate', was: status, library: listing.index!.id }
      }
      throw new AgentToolError(`no configured part library lists ${id}${only ? ` (${only})` : ''}: get_catalog({ external: "library" }) names what they offer`)
    }
    if (action === 'update_from_app') {
      const raw = args.ids
      if (raw !== undefined && !(Array.isArray(raw) && raw.every((x) => typeof x === 'string'))) throw new AgentToolError('ids must be an array of part ids')
      const only = raw === undefined ? null : new Set(raw as string[])
      const discard = optBool(args, 'discardEdits') === true
      const s = ctx.store.getState()
      const take: string[] = []
      const skipped: { id: string; reason: string }[] = []
      for (const copy of s.userPackages) {
        if (only && !only.has(copy.id)) continue
        const builtIn = s.bundledPackages.find((b) => b.id === copy.id)
        if (!builtIn) {
          if (only) skipped.push({ id: copy.id, reason: 'not a built-in part' })
          continue
        }
        if (!builtInChangedSince(copy, builtIn)) {
          if (only) skipped.push({ id: copy.id, reason: "already the app's version, or a version the project chose to keep" })
          continue
        }
        if (editedSinceCopied(copy) && !discard) {
          skipped.push({ id: copy.id, reason: 'edited in this project: pass discardEdits: true to replace it' })
          continue
        }
        take.push(copy.id)
      }
      if (only) for (const id of only) if (!s.userPackages.some((p) => p.id === id)) skipped.push({ id, reason: 'not in this project' })
      const updated = take.length ? ctx.store.updateFromApp(take) : []
      return { updated, ...(skipped.length ? { skipped } : {}) }
    }
    throw new AgentToolError(`unknown library action '${action}'`)
  },
}
