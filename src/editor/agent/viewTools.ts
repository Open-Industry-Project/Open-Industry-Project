// Agent tools for visual capture (live or at a recorded time), live cargo inspection and agent-only undo (docs/agent-tools.md).

import { shellReader } from '../../core/cargoSnapshot'
import { cargoKindName } from '../../core/frame'
import { cargoTiltDeg, cargoYawDeg } from '../../core/project/projectProbe'
import { assetsBusy, whenAssetsQuiet } from '../../render/assetActivity'
import { ISO_CORNERS, type FocusSight } from '../../render/api'
import { commentNumbered } from './commentTools'
import { captureRecordedFrame } from './recordingTools'
import {
  AGENT_LABEL,
  AgentImageResult,
  AgentToolError,
  assertEditable,
  findPart,
  needController,
  optBool,
  optNum,
  optObj,
  optStr,
  optVec3,
  round,
  strList,
  type AgentTool,
  type AgentToolContext,
  type CaptureRect,
} from './toolKit'

const VIEW_FROM: Record<string, [number, number, number]> = {
  iso: [1, 0.8, 1],
  top: [0, 1, 0.0001],
  front: [0, 0.35, 1],
  back: [0, 0.35, -1],
  left: [-1, 0.35, 0],
  right: [1, 0.35, 0],
}

const nextFrame = (): Promise<void> => new Promise((r) => requestAnimationFrame(() => r()))

const CAPTURE_WAIT_MS = 6000
const FRAMES_MIN_MS = 2500
const FRAMES_BEFORE_SHOT = 2

function byDeadline(p: Promise<unknown>, deadline: number): Promise<boolean> {
  return Promise.race([p.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), Math.max(0, deadline - performance.now())))])
}

async function framesDrawn(n: number, ms: number): Promise<boolean> {
  const end = performance.now() + ms
  for (let i = 0; i < n; i++) if (!(await byDeadline(nextFrame(), end))) return false
  return true
}

function bareCanvas(): { rect: CaptureRect; restore: () => void } | null {
  const canvas = [...document.querySelectorAll('canvas')].sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0]
  if (!canvas) return null
  const keep = new Set<Element>()
  for (let el: Element | null = canvas; el; el = el.parentElement) keep.add(el)
  const hidden: HTMLElement[] = []
  for (let el: Element | null = canvas; el?.parentElement; el = el.parentElement) {
    for (const sib of el.parentElement.children) {
      if (keep.has(sib) || !(sib instanceof HTMLElement) || sib.style.visibility === 'hidden') continue
      hidden.push(sib)
      sib.style.visibility = 'hidden'
    }
  }
  const r = canvas.getBoundingClientRect()
  return {
    rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
    restore: () => {
      for (const el of hidden) el.style.visibility = ''
    },
  }
}

async function captureLive(ctx: AgentToolContext, args: Record<string, unknown>): Promise<AgentImageResult> {
  const capture = ctx.shell?.capture
  if (!capture) throw new AgentToolError('capture_view needs the desktop app')
  if (optStr(args, 'from') === 'window') {
    if (args.parts !== undefined) throw new AgentToolError("'parts' frames the 3D view, so it does not go with from: 'window'")
    const image = await capture({ x: 0, y: 0, width: window.innerWidth, height: window.innerHeight })
    if (!image) throw new AgentToolError('the window could not be captured (is it minimized?)')
    return new AgentImageResult({ from: 'window', running: ctx.store.getState().running }, [image])
  }
  const view = needController(ctx).view
  if (!view) throw new AgentToolError('the viewport is still loading; try again in a moment')
  if (view.pilotPose() !== null || view.isVRPresenting?.()) throw new AgentToolError('the user is walking the scene (or in VR), which owns the camera: try again once they leave walk mode')
  const number = optNum(args, 'comment')
  const comment = number === undefined ? undefined : commentNumbered(ctx.store.getState().comments, number)
  if (comment && (args.parts !== undefined || args.from !== undefined)) throw new AgentToolError("'comment' shows the view that comment was written from, so it does not go with 'parts' or 'from'")
  const asked = args.parts === undefined ? undefined : strList(args, 'parts')
  const scene = ctx.store.getState().scene
  for (const id of asked ?? []) findPart(scene, id)
  const line = scene.parts.filter((p) => p.type !== 'building').map((p) => p.id)
  const parts = asked ?? (line.length > 0 ? line : undefined)
  const from = comment ? 'current' : (optStr(args, 'from') ?? 'iso')
  if (from !== 'current' && !VIEW_FROM[from]) throw new AgentToolError(`'from' must be one of: ${[...Object.keys(VIEW_FROM), 'current', 'window'].join(', ')}`)
  const keepCamera = optBool(args, 'keepCamera') ?? false
  const pose0 = view.cameraPose()
  const projection0 = view.projectionMode()
  const auto0 = view.projectionAuto()
  const selected = ctx.store.getState().selectedIds
  let bare: ReturnType<typeof bareCanvas> = null
  const deadline = performance.now() + CAPTURE_WAIT_MS
  const assetsSettled = assetsBusy() ? await byDeadline(whenAssetsQuiet(), deadline) : true
  await byDeadline(view.whenPartsRevealed(), deadline)
  let sight: FocusSight | null = null
  try {
    if (comment) {
      const { position: p, target: at, projection } = comment.view
      view.setProjection(projection)
      view.setCameraPose({ px: p[0], py: p[1], pz: p[2], tx: at[0], ty: at[1], tz: at[2] }, { instant: true })
    }
    if (from === 'iso' && asked !== undefined && asked.length > 0) {
      sight = view.focusOn(asked, { instant: true, from: ISO_CORNERS, see: asked })
    } else {
      if (from !== 'current') {
        const [dx, dy, dz] = VIEW_FROM[from]!
        const len = Math.hypot(dx, dy, dz)
        const dist = Math.hypot(pose0.px - pose0.tx, pose0.py - pose0.ty, pose0.pz - pose0.tz) || 10
        view.setCameraPose({ px: pose0.tx + (dx / len) * dist, py: pose0.ty + (dy / len) * dist, pz: pose0.tz + (dz / len) * dist, tx: pose0.tx, ty: pose0.ty, tz: pose0.tz }, { instant: true })
      }
      if (from !== 'current' || asked) view.focusOn(parts ?? [], { instant: true })
    }
    if (selected.length > 0) ctx.store.selectMany([])
    bare = bareCanvas()
    if (!bare) throw new AgentToolError('the 3D view is not on screen')
    const drawn = await framesDrawn(FRAMES_BEFORE_SHOT, Math.max(FRAMES_MIN_MS, deadline - performance.now()))
    const image = await capture(bare.rect)
    if (!image) throw new AgentToolError('the window could not be captured (is it minimized?)')
    const p = view.cameraPose()
    const held = view.heldParts()
    return new AgentImageResult(
      {
        from,
        ...(comment ? { comment: comment.number } : {}),
        framed: asked ?? (from === 'current' ? 'nothing: the camera as it was' : parts ? 'every part but the building' : 'the whole scene'),
        camera: { position: [p.px, p.py, p.pz].map(round), target: [p.tx, p.ty, p.tz].map(round) },
        ...(from === 'iso' && asked !== undefined && asked.length > 0 ? { corner: `${p.px >= p.tx ? '+' : '-'}x${p.pz >= p.tz ? '+' : '-'}z` } : {}),
        ...(sight && sight.hidden.length > 0 ? { hidden: sight.hidden } : {}),
        ...(sight && sight.untested.length > 0 ? { sightUntested: sight.untested } : {}),
        running: ctx.store.getState().running,
        ...(assetsSettled ? {} : { assetsSettled: false }),
        ...(held > 0 ? { partsHeld: held } : {}),
        ...(drawn ? {} : { viewNotDrawing: 'the editor window drew no new frame (is it minimized?): this picture may show the view from before the camera moved' }),
      },
      [image],
    )
  } finally {
    bare?.restore()
    if (selected.length > 0) ctx.store.selectMany(selected)
    if (!keepCamera) {
      if (comment) view.loadProjection(projection0, auto0)
      view.setCameraPose(pose0, { instant: true })
    }
  }
}

export const captureView: AgentTool = {
  name: 'capture_view',
  description:
    'Capture a clean image of the 3D view (frames parts from iso/top/front/back/left/right/current, or from="window" for full UI). ' +
    'Pass time (sim seconds) to temporarily capture a recorded frame without moving live physics.',
  inputSchema: {
    type: 'object',
    properties: {
      parts: { type: 'array', items: { type: 'string' }, description: 'part ids to frame (default: all non-building parts)' },
      from: { type: 'string', enum: [...Object.keys(VIEW_FROM), 'current', 'window'] },
      keepCamera: { type: 'boolean' },
      comment: { type: 'number', description: 'show the view this review comment was written from (its number)' },
      time: { type: 'number', description: 'optional recorded simulation time (s) to capture' },
    },
    additionalProperties: false,
  },
  run: (ctx, args) => {
    const time = optNum(args, 'time')
    if (time !== undefined) {
      return captureRecordedFrame(ctx, time, () => captureLive(ctx, { ...args, from: optStr(args, 'from') ?? 'current', keepCamera: optBool(args, 'keepCamera') ?? true }))
    }
    return captureLive(ctx, args)
  },
}

export const CARGO_LIST_MAX = 200

export const getCargo: AgentTool = {
  name: 'get_cargo',
  description:
    'List live cargo (pose, size, colour, tilt, yawDeg; plus vel and touching while paused). Optional within {min, max} filter. Use run_test with cargo for deterministic snapshots.',
  inputSchema: {
    type: 'object',
    properties: { within: { type: 'object', description: '{ min: [x,y,z], max: [x,y,z] } in metres' } },
    additionalProperties: false,
  },
  run: async (ctx, args) => {
    const c = needController(ctx)
    if (!c.lastFrame || !ctx.store.getState().running) return { running: false, count: 0, cargo: [] }
    const within = optObj(args, 'within')
    const min = within ? optVec3(within, 'min') : undefined
    const max = within ? optVec3(within, 'max') : undefined
    if (within && (!min || !max)) throw new AgentToolError("'within' needs min and max, each [x, y, z]")
    const paused = ctx.store.getState().paused
    const detail = paused ? await c.sim?.inspectCargo() : null
    const f = c.lastFrame
    if (!f) return { running: false, count: 0, cargo: [] }
    const vel = new Map<number, [number, number, number]>()
    if (detail) for (let i = 0; i < detail.ids.length; i++) vel.set(detail.ids[i]!, [detail.velocities[i * 3]!, detail.velocities[i * 3 + 1]!, detail.velocities[i * 3 + 2]!])
    const touching = new Map(detail?.touching)
    const shell = shellReader(f)
    const cargo: Record<string, unknown>[] = []
    let matched = 0
    for (let i = 0; i < f.count; i++) {
      const pos = [f.positions[i * 3]!, f.positions[i * 3 + 1]!, f.positions[i * 3 + 2]!]
      if (min && max && pos.some((v, k) => v < min[k]! || v > max[k]!)) continue
      matched++
      if (cargo.length >= CARGO_LIST_MAX) continue
      const hex = (k: number): string => Math.round(Math.max(0, Math.min(1, f.colors[i * 3 + k]!)) * 255).toString(16).padStart(2, '0')
      const key = f.shapes?.[i]
      const product = key ? f.shapeRefs?.[key]?.packageId : undefined
      cargo.push({
        id: f.ids[i],
        kind: cargoKindName(f.kinds[i]!),
        ...(product ? { product } : {}),
        position: pos.map(round),
        ...shell?.(f.ids[i]!),
        size: [f.halfExtents[i * 3]! * 2, f.halfExtents[i * 3 + 1]! * 2, f.halfExtents[i * 3 + 2]! * 2].map(round),
        color: `#${hex(0)}${hex(1)}${hex(2)}`,
        tiltDeg: Math.round(cargoTiltDeg(f, i)),
        yawDeg: Math.round(cargoYawDeg(f, i)),
        ...(f.partIds[i] ? { part: f.partIds[i] } : {}),
        ...(vel.has(f.ids[i]!) ? { vel: vel.get(f.ids[i]!)!.map(round) } : {}),
        ...(touching.has(f.ids[i]!) ? { touching: touching.get(f.ids[i]!) } : {}),
      })
    }
    return { running: true, ...(paused ? { paused: true } : {}), simTime: round(f.simTime), count: matched, cargo, ...(matched > cargo.length ? { omitted: matched - cargo.length } : {}) }
  },
}

export const undoTool: AgentTool = {
  name: 'undo',
  description: 'Undo (or redo with redo=true) the agent\'s own latest "Agent: ..." edit. Refuses to undo the user\'s steps.',
  inputSchema: { type: 'object', properties: { redo: { type: 'boolean' } }, additionalProperties: false },
  run: ({ store }, args) => {
    assertEditable(store)
    if (store.getState().collab) throw new AgentToolError('undo is not offered in a shared project: its history is shared')
    const redo = optBool(args, 'redo') ?? false
    const h = store.getEditHistory()
    const entry = redo ? h.events[h.cursor] : h.events[h.cursor - 1]
    if (!entry) throw new AgentToolError(`nothing to ${redo ? 'redo' : 'undo'}`)
    if (!entry.label.startsWith(`${AGENT_LABEL}:`)) throw new AgentToolError(`the step to ${redo ? 'redo' : 'undo'} is the user's ("${entry.label}"), not the agent's`)
    if (redo) store.redo()
    else store.undo()
    return { [redo ? 'redone' : 'undone']: entry.label }
  },
}
