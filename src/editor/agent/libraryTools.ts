// The desktop parts shelf and built-in updates (docs/parts-shelf.md, docs/agent-tools.md).

import { builtInChangedSince, editedSinceCopied } from '../../core/builtInVersion'
import { runInstallShelf, runPutOnShelf } from './shelfTools'
import { AgentToolError, assertEditable, optBool, str, type AgentTool } from './toolKit'

export const managePartLibrary: AgentTool = {
  name: 'manage_part_library',
  description:
    'Install or sync project parts (not an undo step). Actions: install_shelf (id, update?), ' +
    'put_on_shelf (id, replace?), update_from_app (ids?, discardEdits?). List available parts with get_catalog({ external: "shelf" }).',
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['install_shelf', 'put_on_shelf', 'update_from_app'] },
      id: { type: 'string', description: 'part id' },
      ids: { type: 'array', items: { type: 'string' }, description: 'update_from_app: specific part ids (default: all outdated built-ins)' },
      update: { type: 'boolean', description: 'install_shelf: replace an existing copy in this project' },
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
