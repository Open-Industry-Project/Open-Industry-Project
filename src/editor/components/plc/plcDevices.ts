import { useMemo, useRef } from 'react'
import { commsParamOf } from '../../../core/conveyor/conveyorDirection'
import { deviceTags } from '../../../plc'
import { deviceNames, publicDeviceTag } from '../../../plc/deviceLink'
import { forceKeyOf } from '../../program/plcForces'
import type { PartInstance } from '../../../core/types'
import type { EditorStore } from '../../store/store'
import type { OrganizerDevices } from './OrganizerTree'
import type { PlcPanelCtx } from './plcPanelParts'

// The scene's devices as the PLC panel hands them to the organizer tree (OrganizerTree.tsx `OrganizerDevices`): the
// list, selecting one in the scene, and wiring a tag field.
//
// None of it is about the program - it is the scene. An edit here is the Inspector's own: one part's params, committed to the scene, so it is an ordinary document edit that
// undoes, saves and replicates like one made in the Inspector (docs/document-and-run.md: only authoring writes the
// document). Nothing here touches the program text.

/** One part's params changed - the same commit the Inspector's field makes. */
function patchPart(store: EditorStore, id: string, label: string, patch: Record<string, unknown>): void {
  const scene = store.getState().scene
  store.commit(label, { ...scene, parts: scene.parts.map((p) => (p.id === id ? ({ ...p, params: { ...(p.params as Record<string, unknown>), ...patch } } as PartInstance) : p)) }, { coalesceKey: `param:${id}:${Object.keys(patch).join(',')}` })
}

/**
 * The Devices section's list and its edits.
 *
 * Memoized on the scene's parts and PLC mapping, since the object is a
 * prop of the tree's memoized `Popups`: a new one on every render would defeat what keeps opening a menu from
 * re-rendering a tree of hundreds of tag rows. Everything the callbacks need is read from the store when they run.
 */
export function useOrganizerDevices(ctx: PlcPanelCtx): OrganizerDevices {
  const { store } = ctx
  const panel = useRef(ctx)
  panel.current = ctx
  // Not the panel's `readOnly`: that is also true of a program written for a dialect this build cannot edit
  // (core/dialect.ts), and a part's wiring is the scene's, not the program's. A view-only link gates both, and is the one that belongs here.
  const device = store.getState().controller?.devices?.find(d => d.name === ctx.state.editingPlc)
  const readOnly = ctx.state.readOnly || (!!device && ctx.state.running)
  const names = useMemo(() => device && deviceNames(device), [device])
  const list = useMemo(() => {
    const all = deviceTags(ctx.state.scene.parts)
    if (!names) return all
    const prefix = names.name + '::'
    return all.flatMap(part => {
      const fields = part.fields.flatMap(field => {
        if (field.value.startsWith(prefix)) return [{ ...field, value: field.value.slice(prefix.length) }]
        const instance = names.bindings.find(b => field.value.startsWith(b.publicName + '.'))
        return instance ? [{ ...field, value: instance.local + field.value.slice(instance.publicName.length) }] : []
      })
      return fields.length ? [{ ...part, fields }] : []
    })
  }, [ctx.state.scene.parts, names])
  return useMemo(
    () => ({
      list,
      readOnly,
      select: (id) => store.select(id),
      setTag: (id, key, value) => patchPart(store, id, `Edit ${key}`, { [key]: names && value ? publicDeviceTag(names, value) : value }),
      setComms: (id, on) => {
        // the part's declared switch (package.commsParam); a part without one is always connected, nothing to write
        const part = store.getState().scene.parts.find((p) => p.id === id)
        const key = part ? commsParamOf(part as { type: string; packageId?: string }) : undefined
        if (key) patchPart(store, id, 'Edit Enable Comms', { [key]: on })
      },
      // through the panel's doors, which reach the controller as it is when called
      forcing: {
        keyOf: (tag) => forceKeyOf(tag, panel.current.watch(), panel.current.aliases()),
        forces: () => panel.current.forces(),
        onForces: (cb) => panel.current.onForces(cb),
        force: (key) => panel.current.force(key),
        release: (key) => panel.current.releaseForce(key),
        onProgramStatus: (cb) => panel.current.onProgramStatus(cb),
      },
    }),
    [list, readOnly, store, names],
  )
}
