// Agent tools for live user context and desktop project-folder sync (docs/agent-tools.md).

import { partDisplayNames } from '../../core/parts/partDisplayName'
import { getPackage } from '../../core/parts/partRegistry'
import type { SdkPart } from '../../core/types'
import { readPlcReading } from '../program/plcReading'
import { syncFolderAndReport } from '../project/projectFolderSync'
import { reviewChanges } from './agentReview'
import { commentsContext } from './commentTools'
import { round, type AgentTool } from './toolKit'
import { walkthroughContext } from './tutorialTools'

const SELECTION_SHOWN = 25

export const getContext: AgentTool = {
  name: 'get_context',
  description:
    'Read what the user is focused on: selected parts, isolated part, PLC open POU/cursor, run state, camera pose, active walkthrough, open review comments, and review status of your previous edits.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  run: ({ store, session, controller }) => {
    const s = store.getState()
    const view = controller?.view
    const pose = view?.restingPose()
    const camera = pose && view ? { position: [pose.px, pose.py, pose.pz].map(round), target: [pose.tx, pose.ty, pose.tz].map(round), projection: view.projectionMode() } : null
    const byId = new Map(s.scene.parts.map((p) => [p.id, p]))
    const labels = s.selectedIds.length > 0 ? partDisplayNames(s.scene.parts) : null
    const selected = s.selectedIds.flatMap((id) => {
      const p = byId.get(id)
      if (!p) return []
      const pkg = p.type === 'part' ? (p as SdkPart).packageId : undefined
      return [{ id, ...(p.name?.trim() ? { name: p.name } : { label: labels?.get(id) }), ...(pkg ? { package: pkg, packageName: getPackage(pkg)?.name } : { type: p.type }), position: p.position.map(round) }]
    })
    const activity = session?.getSnapshot()
    const pending = session?.pending() ?? []
    return {
      selection: selected.slice(0, SELECTION_SHOWN),
      ...(selected.length > SELECTION_SHOWN ? { selectionCount: selected.length } : {}),
      ...(s.focusedPartId ? { isolatedPart: s.focusedPartId } : {}),
      ...(s.selectedRigNode ? { selectedRigNode: s.selectedRigNode } : {}),
      ...(s.packageEdit ? { editingDefinition: s.packageEdit.packageId } : {}),
      plcPanel: readPlcReading(),
      running: s.running,
      ...(s.running ? { paused: s.paused } : {}),
      tool: s.tool,
      mode: s.mode,
      readOnly: s.readOnly,
      review:
        activity?.baseline && pending.length > 0
          ? {
              steps: pending.map((e) => e.label),
              personStepsInRun: session!.userStepsInRun().map((e) => e.label),
              changes: reviewChanges(activity.baseline, store),
            }
          : null,
      lastAnswer: activity?.answer ?? null,
      walkthrough: walkthroughContext(),
      comments: commentsContext(store),
      camera,
    }
  },
}

export const syncFolder: AgentTool = {
  name: 'sync_folder',
  description: 'Sync files written directly into the desktop project folder into the editor, reporting loaded files, conflicts, heldWhileShared, stoppedRun or folderError.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  run: async ({ store }) => {
    const report = await syncFolderAndReport()
    if (report === null) return { folder: null, note: 'this project is not kept in a folder' }
    const { folderPath, folderConflict, folderHeldWhileShared, folderError } = store.getState()
    return {
      folder: folderPath,
      ...report,
      ...(folderConflict && folderConflict.length > 0 ? { conflict: folderConflict } : {}),
      ...(folderHeldWhileShared && folderHeldWhileShared.length > 0 ? { heldWhileShared: folderHeldWhileShared } : {}),
      ...(folderError ? { folderError } : {}),
    }
  },
}
