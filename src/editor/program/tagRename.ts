// A tag renamed with the wiring that names it, as one plan over the program and the scene: what the agent door's
// rename_tag commits and scripts/rename-tag.mjs writes into a project folder. The PLC panel's rename
// (plcPanelParts.tsx renameDeclaration) makes the same three calls; it loads plc/tags.ts lazily, so it does not
// import this module.

import type { Controller } from '../../core/controller'
import type { SceneJSON } from '../../core/types'
import { controllerFor } from '../../plc/controller'
import { renameLinkedTags, tagRenamer } from '../../plc/controllerEdits'
import { renameTag, scopeOfPou, tagNameError, tagRenamesForScene, tagScopes } from '../../plc/tags'
import { deviceNames, publicDeviceTag } from '../../plc/deviceLink'
import { localTable, projectTable } from '../../plc/deviceInterface'
import { rewireTags } from './controllerRewire'

export type TagRenamePlan =
  | { error: string }
  | {
      error: null
      source: string
      /** Only a stored task table can have links. Keep implicit tables implicit. */
      controller: Controller | null
      /** null when no part was wired to the tag */
      scene: SceneJSON | null
      /** the ids of the parts rewired */
      parts: string[]
      /** the scene's names for the tag before the rename (`Run`, or `Main.Run` for each instance) */
      oldNames: string[]
    }

/**
 * Rename tag `from` to `to` in `source`, and point every part wired to it at the new name. `pou` is the PROGRAM,
 * FUNCTION_BLOCK or FUNCTION that declares the tag, or '' for a top-level (controller) tag. `controller` is the
 * stored task table (null for a program with none), `scanMs` its scan time. A refused rename comes back with the
 * reason and changes nothing.
 */
export function planTagRename(scene: SceneJSON, source: string, controller: Controller | null, scanMs: number, pou: string, from: string, to: string, plc?: string): TagRenamePlan {
  const scope = scopeOfPou(pou)
  const name = to.trim()
  const declares = (text: string) => !!pou && tagScopes(text).some(t => t.scope.kind === 'pou' && t.scope.name.toUpperCase() === pou.toUpperCase())
  const matches = controller?.devices?.filter(d => plc ? d.name === plc : declares(d.source)) ?? []
  if (plc && plc !== '$project' && !matches.length) return { error: `No PLC named "${plc}".` }
  if (matches.length > 1 || (!plc && matches.length && declares(source))) return { error: 'Specify the PLC that owns this program.' }
  const device = matches[0]
  if (controller && device) {
    const bad = tagNameError(device.source, scope, name)
    if (bad) return { error: bad }
    const edit = renameTag(device.source, scope, from, name)
    if (edit.error !== null) return { error: edit.error }
    const own = localTable(device)
    const changes = tagRenamesForScene(device.source, scope, from, name, own).filter(r => !pou || r.from.includes('.'))
    const names = deviceNames(device)
    const wires = changes.map(r => ({ from: publicDeviceTag(names, r.from), to: publicDeviceTag(names, r.to) }))
    const rewired = rewireTags(scene, wires)
    const devices = controller.devices!.map(d => d !== device ? d : { ...d, ...renameLinkedTags(own, changes), source: edit.source })
    return { error: null, source, controller: renameLinkedTags({ ...controller, devices }, wires),
      scene: rewired?.scene ?? null, parts: rewired?.parts ?? [], oldNames: wires.map(r => r.from) }
  }
  const bad = tagNameError(source, scope, name)
  if (bad !== null) return { error: bad }
  const edit = renameTag(source, scope, from, name)
  if (edit.error !== null) return { error: edit.error }
  const renames = tagRenamesForScene(source, scope, from, name, controllerFor(source, controller && projectTable(controller), scanMs))
  const rewired = rewireTags(scene, renames)
  return {
    error: null,
    source: edit.source,
    controller: controller && renameLinkedTags(controller, renames),
    scene: rewired?.scene ?? null,
    parts: rewired?.parts ?? [],
    oldNames: renames.map((r) => r.from),
  }
}

/**
 * The kept tests that still name a renamed tag, by name: a rename moves the code and the wiring, not the tests, and a
 * test naming the old tag fails with `tag "X" never appeared`. Include indexed cells and members.
 */
export function testsNamingTag(tests: readonly { name?: string }[], oldNames: readonly string[]): string[] {
  const named = tagRenamer(oldNames.map(from => ({ from, to: from })))
  const mentions = (v: unknown): boolean =>
    typeof v === 'string' ? named(v) !== undefined : Array.isArray(v) ? v.some(mentions) : typeof v === 'object' && v !== null ? Object.values(v).some(mentions) : false
  return tests.flatMap((t, i) => {
    const { name, ...spec } = t
    return mentions(spec) ? [name ?? `test ${i + 1}`] : []
  })
}
