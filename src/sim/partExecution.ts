import type Jolt from 'jolt-physics'
import * as behavior from './embeddedBehavior'
import type { FrameBeamHit, ZoneMix } from '../core/frame'
import { reportPartDiagnostic } from '../core/parts/partDiagnostics'
import type { BehaviorBus } from './behaviorBus'
import type { CargoFlow } from './cargoFlow'
import type { CargoRegistry } from './cargoRegistry'
import { newSleepState, noteCall, stillWaiting, waitCheck, waits } from './partSleep'
import { advanceTravel, newTravelCount, travelWritten, writeTravel } from './travelCount'
import { driveDeckEntries, ownDriveSpeed } from './deckDrive'
import type { SimFlowFacts } from './flowFacts'
import type { PilotCapsule } from './pilotCapsule'
import type { RigDriver } from './rigDriver'
import type { SensorRegistry } from './sensorRegistry'
import type { LoadCells } from './loadCells'
import type { BehaviorRecord, LiveBox } from './worldTypes'

interface PartDependencies {
  bus: BehaviorBus
  sensors: SensorRegistry
  loadCells: LoadCells
  rigDriver: Pick<RigDriver, 'moved' | 'wake'>
  pilot: Pick<PilotCapsule, 'body'>
  cargo: CargoRegistry
  flow: Pick<CargoFlow, 'fulfillSpawns' | 'fulfillDespawns' | 'fulfillCargoOps'>
  flowFacts: Pick<SimFlowFacts, 'spawned' | 'robotFailed'> | null
  bodyInterface: Jolt.BodyInterface
  wakeAllParts: boolean
  castAllBeams: boolean
  phaseMs: { beams: number; zones: number; script: number }
  scriptMsByPart: Map<string, number>
  worstScriptCall: { ms: number; partId: string; step: number }
}

const CARGO_WAKE_MARGIN = 0.05

/** Sensing and commands stay in attachment order. A spawn can affect a later sensor in this tick. */
export class PartExecution {
  constructor(private readonly deps: PartDependencies) {}

  /** Only these parts can have changed a surface command. The list lasts until the next tick. */
  run(step: number, hz: number, dt: number, perfParts: boolean): readonly BehaviorRecord[] {
    this.called.length = 0
    this.deps.bus.partsPhase(true)
    try {
      this.tickBehaviors(step, step / hz, dt, perfParts)
      return this.called
    } finally {
      this.deps.bus.partsPhase(false)
    }
  }

  /** A part that waits through this step: its travel is counted (travelCount.ts). Stopped, the count and the tags
   *  stand. */
  private countWaiting(b: BehaviorRecord, dt: number): void {
    // A later branch can read an edge on a tag this part did not read last time.
    const inputs = b.sleep?.tags
    if (inputs && inputs.cur !== this.deps.bus.tags) inputs.cur = this.deps.bus.tags
    const tr = b.travel
    if (tr !== undefined && tr.on && tr.speed !== 0) {
      const pulse = advanceTravel(tr, dt)
      // a pulse-only count reads the same on most steps: the part's table is copied only when it changes
      if (travelWritten(tr, pulse, b.tags)) return
      const tags = { ...b.tags }
      writeTravel(tr, pulse, tags)
      this.deps.bus.setPartTags(b, tags)
    }
  }

  private readonly called: BehaviorRecord[] = [] // this tick: every `step` part, and the `react` parts with a reason
  private tickBehaviors(step: number, simTime: number, dt: number, perfParts: boolean): void {
    const bus = this.deps.bus
    const behaviors = bus.behaviors
    if (behaviors.length === 0) return
    // a film web lasts one tick: a wrapper that is still wrapping asks for it again below (fulfillWraps)
    for (const m of this.deps.cargo.dressings.values()) for (const d of m.values()) if (d.web) delete d.web
    bus.beginTick(simTime)
    // the PLC→part half of the device-IO bus: the latest ST tag values, the same flat (global) map for every
    // behavior; a behavior reads the tag names it knows from its params.
    const tags = bus.tags
    const driven = bus.driven // (output ownership: set between steps, never inside one)
    // the conveying decks that went stopped→running this tick: a box that slept on a stopped belt must be woken
    // or the surface velocity below never reaches it (see wakeCargoOn). Edge-triggered, so no work at steady state.
    const started: BehaviorRecord[] = []
    const startedDecks: Jolt.Body[] = [] // single decks of a zoned bed that started (see wasDeckConveying)
    // Snapshot every conveying part's commanded speed once, before the loop, so a spawner's interlock
    // (ctx.conveyorRunning) reads the same values regardless of behavior order - a deterministic 1-tick lag on
    // this tick's conveyor updates (which happen below), invisible at spawn cadences. undefined ⇒ no conveyors.
    const conveyorSpeeds = bus.speedSnapshot()
    const sensors = this.deps.sensors
    // Nothing every part is handed changed in a way only a call can answer: no click, no PLC memory to read, no
    // cargo inspected, and no test asking for every part or every beam.
    const calm = !this.deps.wakeAllParts && !this.deps.castAllBeams && !bus.anyUse
    const senseRev = sensors.rev * 4096 + this.deps.loadCells.rev
    const schedule = bus.schedule
    let cargoRev = this.deps.cargo.listRev
    schedule.begin(
      behaviors.length, calm, tags, driven, conveyorSpeeds, senseRev, this.deps.rigDriver.moved,
      this.deps.cargo, !!this.deps.pilot.body, sensors.beamPartCount,
    )
    const check = waitCheck.on
    for (let at = check ? 0 : schedule.next(0); at < behaviors.length; at = check ? at + 1 : schedule.next(at + 1)) {
      const b = behaviors[at]!
      const skipped = check && schedule.next(at) !== at
      // a waiting part with nothing new to be handed is left out before its input is put together (partSleep.ts)
      let unasked = false
      const waiting = calm && stillWaiting(b, tags, driven, conveyorSpeeds, senseRev, sensors, this.deps.loadCells)
      if (waiting === true) {
        if (!skipped) schedule.park(b, at, sensors.beamReach)
        if (!check) {
          this.countWaiting(b, dt)
          continue
        }
        unasked = true // (a test's check: asked the long way below, which has to agree)
      }
      if (skipped && !unasked) throw new Error(`part '${b.partId}' was left out of the schedule with changed inputs`)
      // C-sensing: cast this part's sensor beams against cargo and hand the nearest hits in as `input.beams`
      const beamOnly = waiting === 'cast' && !check
      const emitters = beamOnly ? b.sense!.emitters : b.partId ? sensors.beamsOf(b.partId) : undefined
      const single = emitters?.length === 1 && emitters[0]!.link === undefined
      let beams: Record<string, FrameBeamHit> | undefined
      if (emitters) {
        const tb = perfParts ? performance.now() : 0
        // The record by link name is built again only on a step where a beam reads something new. Most beams
        // read the same on most steps, and on a line with 840 of them building every entry each step cost a third of
        // the time this loop spends outside the parts.
        const list = (b.beamList ??= [])
        const n = emitters.length
        // every beam read clear last time and nothing is near any of them: they read clear again, and none is cast
        // The first query also prepares the bounds for the next step.
        const quiet = !this.deps.castAllBeams && waiting !== 'cast' && b.beamsClear !== false &&
          sensors.nothingNear(emitters, b) && b.beamsClear === true && b.beamHits !== undefined && list.length === n
        if (quiet) {
          beams = b.beamHits
          b.beamBoxes = undefined
        } else if (single) {
          // A single ray has no row to reduce. The body can change even if the reading stays the same.
          const e = emitters[0]!
          const was = list[0]
          const now = sensors.castBeam(e.origin, e.dir, e.range, was)
          const hit = sensors.lastBeamHit.box
          b.beamsClear = !now.hit && now.distance === e.range
          if (!hit) b.beamBoxes = undefined
          else if (b.beamBoxes?.[e.name] !== hit) b.beamBoxes = { [e.name]: hit }
          beams = b.beamHits
          if (now !== was || !beams || list.length !== 1) {
            list[0] = now
            list.length = 1
            beams = { [e.name]: now }
            bus.setBeams(b, beams)
          }
        } else {
          let changed = b.beamHits === undefined || list.length !== n
          let hitBoxes: Record<string, LiveBox> | undefined
          let rowNearest: Record<string, number> | undefined
          let clear = true
          for (let i = 0; i < n; i++) {
            const e = emitters[i]!
            const was = list[i]
            const now = sensors.castBeam(e.origin, e.dir, e.range, was)
            const hit = sensors.lastBeamHit.box
            if (hit) {
              ;(hitBoxes ??= {})[e.name] = hit
              // a row of beams marks what its nearest ray saw
              if (e.link !== undefined && (rowNearest === undefined || !(e.link in rowNearest) || now.distance < rowNearest[e.link]!)) {
                ;(rowNearest ??= {})[e.link] = now.distance
                hitBoxes[e.link] = hit
              }
            }
            if (now.hit || now.distance !== e.range) clear = false
            if (now !== was) {
              changed = true
              list[i] = now
            }
          }
          if (changed) {
            list.length = n
            beams = {}
            for (let i = 0; i < n; i++) {
              const e = emitters[i]!
              const now = list[i]!
              beams[e.name] = now
              // a row of beams also reads as one, under its link's name: its nearest hit, or clear
              if (e.link !== undefined) {
                const row = beams[e.link]
                if (row === undefined || (now.hit && (!row.hit || now.distance < row.distance))) beams[e.link] = now
              }
            }
          } else beams = b.beamHits
          bus.setBeams(b, beams)
          b.beamBoxes = hitBoxes // what ctx.markHit marks, so the mark lands on the body the part saw
          b.beamsClear = clear
        }
        if (perfParts) this.deps.phaseMs.beams += performance.now() - tb
        if (waiting === 'cast' && beams === b.sleep!.beams) {
          if (!check) {
            this.countWaiting(b, dt)
            continue
          }
          unasked = true
        }
      }
      const inp = (b.input ??= { simTime, position: b.pos, forward: b.fwd })
      const sl = (b.sleep ??= newSleepState(behavior.partTags(b.handle)))
      inp.simTime = simTime
      inp.tags = tags
      inp.beams = beams
      inp.conveyorSpeeds = conveyorSpeeds
      // A changed single ray has no row aliases. stillWaiting already checked pose, feedback,
      // zones, weights and tag reads. A click from an earlier step must still clear.
      if (beamOnly && single) {
        inp.used = false
        inp.usedLinks = undefined
        sl.idle = false
      } else {
        const zoneList = b.partId ? sensors.zonesOf(b.partId) : undefined // C-despawn
        let zones: Record<string, number> | undefined
        let zoneAges: Record<string, number> | undefined
        let zoneMarks: Record<string, Record<string, number>> | undefined
        let zoneMix: Record<string, ZoneMix> | undefined
        if (zoneList) {
          const tz = perfParts ? performance.now() : 0
          zones = {}
          zoneAges = {}
          for (const z of zoneList) {
            zones[z.name] = sensors.countZone(z, b.partId)
            zoneAges[z.name] = sensors.lastZoneAge
            if (sensors.lastZoneMarks) (zoneMarks ??= {})[z.name] = sensors.lastZoneMarks
            if (sensors.lastZoneMix) (zoneMix ??= {})[z.name] = sensors.lastZoneMix
          }
          if (perfParts) this.deps.phaseMs.zones += performance.now() - tz
        }
        const used = b.partId ? bus.wasUsed(b.partId) : false // C-interaction: a click this tick
        // Overwrite optional inputs too, so a missing value clears the previous step's.
        inp.position = b.pos
        inp.forward = b.fwd
        inp.driven = driven
        inp.zones = zones
        inp.zoneAges = zoneAges
        inp.zoneMarks = zoneMarks
        inp.zoneMix = zoneMix
        inp.weights = b.partId ? this.deps.loadCells.readingsOf(b.partId) : undefined // ctx.weight
        inp.joints = b.measuredJoints
        inp.grips = b.heldGrips
        inp.gripWidths = b.heldWidths
        inp.used = used
        inp.usedLinks = used && b.partId ? bus.usedLinks(b.partId) : undefined
        if (waits(sl, inp, this.deps.wakeAllParts || (b.partId !== undefined && bus.wasPoked(b.partId)))) {
          // (its inputs are what it was last handed, so the read-back is as it was then)
          b.calmRev = b.feedbackRev ?? 0
          this.countWaiting(b, dt)
          continue
        }
        if (unasked) throw new Error(`part '${b.partId ?? ''}' would have been left out of this step, but its inputs are not what it was last handed (partSleep.ts: stillWaiting and inputsSame disagree)`)
      }
      this.called.push(b)
      const ts = perfParts ? performance.now() : 0
      const parsed = behavior.stepDirect(b.handle, inp, dt)
      if (perfParts) {
        const tsd = performance.now() - ts
        this.deps.phaseMs.script += tsd
        const sk = b.partId ?? '#anon'
        this.deps.scriptMsByPart.set(sk, (this.deps.scriptMsByPart.get(sk) ?? 0) + tsd)
        if (tsd > this.deps.worstScriptCall.ms) {
          this.deps.worstScriptCall.ms = tsd
          this.deps.worstScriptCall.partId = sk
          this.deps.worstScriptCall.step = step
        }
      }
      if (!parsed) {
        // a throwing step() would vanish here - report it (deduped: one entry, a bumped count) so the
        // author sees why the part froze at its last-good output instead of debugging a silent stall.
        const msg = behavior.error()
        if (msg) reportPartDiagnostic({ source: 'step', partId: b.partId ?? '', message: msg, simTime })
        continue
      }
      try {
        const sv = parsed.surfaceVelocity
        driveDeckEntries(b, parsed, sv) // C-convey (deckDrive.ts): every conveying deck, in place, arc over linear
        if (b.copyDecks) {
          // a copy whose belt starts wakes the cargo asleep on it, as a zone of an accumulating bed does
          for (const cd of b.copyDecks) {
            const speeds = parsed.copySpeeds?.[cd.link]
            for (let i = 0; i < cd.bodies.length; i++) {
              const on = (speeds?.[i] ?? 0) !== 0
              if (on && !cd.was[i]) startedDecks.push(cd.bodies[i]!)
              cd.was[i] = on
            }
          }
        }
        // stopped→running edge for this deck (linear speed = sv·forward, or arc omega): flag a cargo wake below.
        if (b.conveyorEntries || b.entry) {
          const conveying = parsed.arc ? parsed.arc.omega !== 0 : parsed.deckSpeed !== undefined ? (typeof parsed.deckSpeed === 'number' ? parsed.deckSpeed !== 0 : parsed.deckSpeed.some((v) => v !== 0)) : sv ? sv[0] * b.fwd[0] + sv[2] * b.fwd[2] !== 0 : false
          if (conveying && !b.wasConveying) started.push(b)
          b.wasConveying = conveying
          if (Array.isArray(parsed.deckSpeed) && b.deckBodies) {
            const was = (b.wasDeckConveying ??= [])
            const decks = b.deckBodies
            for (let i = 0; i < decks.length; i++) {
              const on = parsed.deckSpeed[i] !== undefined && parsed.deckSpeed[i] !== 0
              if (on && !was[i] && b.wasConveying) startedDecks.push(decks[i]!)
              was[i] = on
            }
          }
          // a deck with a drive of its own (ctx.setDeckDrive) starts on its own edge
          if (parsed.deckDrives && b.deckLinks && b.deckBodies) {
            const was = (b.wasOwnDriveRunning ??= [])
            const links = b.deckLinks
            for (let i = 0; i < links.length; i++) {
              const d = parsed.deckDrives[links[i]!]
              const on = d !== undefined && ownDriveSpeed(d, b.fwd) !== 0
              if (on && !was[i]) startedDecks.push(b.deckBodies[i]!)
              was[i] = on
            }
          } else if (b.wasOwnDriveRunning) b.wasOwnDriveRunning = undefined
        }
        // live interlock speed: a spawner gating on this conveyor reads the behavior's commanded (PLC-gated /
        // reversed) forward speed, not just the saved param - so spawning pauses the moment a run tag stops the
        // belt, and resumes when it runs again. Only for conveying parts (a jointed rig commands no sv).
        // An arc-driving behavior (SDK curved conveyor) commands `arc.omega` (rad/s), not a linear sv; record
        // the signed omega as its speed (arc takes precedence over sv, mirroring the entry drive above): the interlock gate
        // only compares against 0, and omega is nonzero exactly while the curve runs.
        if (b.partId && (b.conveyorEntries || b.entry)) {
          // per-deck speeds (an accumulating bed): the part reads as running while its infeed deck (the first) runs
          const deckRun = parsed.deckSpeed === undefined ? undefined : typeof parsed.deckSpeed === 'number' ? parsed.deckSpeed : (parsed.deckSpeed[0] ?? 0)
          // ...and so it does while that deck runs on a drive of its own
          const infeed = parsed.deckDrives && b.deckLinks ? parsed.deckDrives[b.deckLinks[0]!] : undefined
          bus.setConveyorSpeed(b.partId, infeed ? ownDriveSpeed(infeed, b.fwd) : parsed.arc ? parsed.arc.omega : deckRun !== undefined ? deckRun : sv ? sv[0] * b.fwd[0] + sv[2] * b.fwd[2] : 0)
        }
        // capture commanded joints/grips/lamps/subPoses (rig) for parts tracked by id; frame() carries them to the view
        if (b.partId) {
          // A sensor can change distance every step while its indicator stays on. The runtime
          // replaces command tables on writes and shares the empty and single-indicator tables.
          const pose = !!parsed.drive || b.joints !== parsed.joints || b.subPoses !== parsed.subPoses
          const grips = b.grips !== parsed.grips
          if (b.rigIndex !== undefined && (pose || grips)) this.deps.rigDriver.wake(b.rigIndex)
          if (pose || b.mobile || b.copyDecks || b.values !== parsed.values ||
              b.displays !== parsed.displays || b.lamps !== parsed.lamps) {
            bus.noteCommands(b.partId)
            b.joints = parsed.joints
            b.lamps = parsed.lamps
            b.values = parsed.values
            b.displays = parsed.displays
            b.subPoses = parsed.subPoses
            if (b.copyDecks) b.copySpeeds = parsed.copySpeeds ?? {}
          }
          if (grips) {
            b.grips = parsed.grips
            b.gripsOn = false
            for (const g in b.grips) {
              if (b.grips[g] === true) {
                b.gripsOn = true
                break
              }
            }
          }
        }
        // a behavior's tag writes are captured for any part (deck or rig): the part→PLC half of the bus.
        // (copied before the travel count is added: an output table is the runtime's, and one the part did not write
        // is shared by every part)
        const written = parsed.travel !== undefined ? { ...parsed.tags } : (parsed.tags ?? {})
        // ctx.countTravel: this step's travel, at the speed the part just gave. A call that did not ask stops the count.
        if (parsed.travel !== undefined) {
          const tr = (b.travel ??= newTravelCount())
          tr.speed = parsed.travel.speed
          tr.encoderKey = parsed.travel.encoderKey
          tr.pulseKey = parsed.travel.pulseKey
          tr.pitch = parsed.travel.pitch
          tr.on = true
          writeTravel(tr, advanceTravel(tr, dt), written)
        } else if (b.travel !== undefined) b.travel.on = false
        bus.setPartTags(b, written)
        // C-spawn: fulfill cargo-spawn requests at the part's pose + (rotated) local offset
        if (parsed.spawns && parsed.spawns.length > 0) {
          const before = this.deps.cargo.boxes.length
          this.deps.flow.fulfillSpawns(b, parsed.spawns)
          if (this.deps.flowFacts && b.partId) this.deps.flowFacts.spawned(before, b.partId) // a fact about the box can name where it came from
        }
        // a robot job that ended on a failed step: a fact saying which step and why
        if (parsed.robotFailed && this.deps.flowFacts && b.partId) this.deps.flowFacts.robotFailed(b.partId, b.pos, parsed.robotFailed)
        // C-despawn: remove cargo in the requested zones (a sink)
        if (parsed.despawns && parsed.despawns.length > 0) this.deps.flow.fulfillDespawns(b, parsed.despawns)
        // product state: mark / dress / join / split the cargo in a zone (ctx.mark etc.), in call order
        if (parsed.cargoOps && parsed.cargoOps.length > 0) this.deps.flow.fulfillCargoOps(b, parsed.cargoOps)
        // C-drive: integrate the base velocity into the part's live root pose (b.pos/b.fwd), so its rig bodies
        // follow + the behavior reads the new pose next tick (ctx.position/forward). Marks the part mobile.
        if (parsed.drive) {
          const yaw = Math.atan2(-b.fwd[2], b.fwd[0]) + parsed.drive.turn * dt
          b.fwd = [Math.cos(yaw), 0, -Math.sin(yaw)]
          const v = parsed.drive.forward * dt
          b.pos = [b.pos[0] + b.fwd[0] * v, b.pos[1], b.pos[2] + b.fwd[2] * v]
          b.mobile = true
        }
        noteCall(sl, inp, parsed)
        b.calmRev = b.feedbackRev ?? 0
      } catch {
        // a script error already surfaced via behavior.error(); leave the last velocity/joints in place
      }
      if (this.deps.cargo.listRev !== cargoRev) {
        cargoRev = this.deps.cargo.listRev
        schedule.cargoEdited(at)
      }
    }
    for (const b of started) this.wakeCargoOn(b)
    if (startedDecks.length) this.wakeCargoOnDecks(startedDecks)
    bus.clearUses() // each "use" pulses ctx.used() for exactly the tick after the click
  }

  /**
   * A deck just started: wake the cargo resting on it, so a box that slept on the stopped belt starts riding again
   * (a sleeping body gets no contact callbacks, so the deck's surface velocity can't reach it otherwise). Anything
   * stacked on that cargo wakes with it next step, as Jolt wakes a sleeping body an active one touches.
   *
   * Only the cargo on that deck: waking every cargo body in the scene has a cost. Each wake settles a resting
   * stack a little further into the penetration slop, so the demo's floor stock of empty pallets, woken at every
   * start, would ratchet down and lean until it fell through itself (palletStack.test.ts; bodyFactory.ts
   * buildPalletShape holds that stack up either way), and every sleeping pile would rejoin the solver on the tick
   * the line starts.
   *
   * Only cargo, too. Cargo and the kinematic bodies of parts share a layer, so activating every body in the deck's
   * bounds also woke the frames, guards and sensors there. On a 420-part line whose program starts every conveyor
   * together that was 2,900 bodies awake for over a second, and 5 ms a step in the solver with two boxes on the line.
   */
  private wakeCargoOn(b: BehaviorRecord): void {
    this.wakeCargoOnDecks(b.deckBodies ?? (b.body ? [b.body] : []))
  }

  private wakeCargoOnDecks(decks: readonly Jolt.Body[]): void {
    if (this.deps.cargo.boxes.length === 0 || decks.length === 0) return
    const m = CARGO_WAKE_MARGIN
    // each deck's bounds, grown so cargo resting on the top face, whose bounds only touch the deck's, is inside for
    // certain. Copied out, because GetWorldSpaceBounds is a reference into the body.
    const reach = new Float64Array(decks.length * 6)
    for (let i = 0; i < decks.length; i++) {
      const b = decks[i]!.GetWorldSpaceBounds()
      const lo = b.mMin
      const hi = b.mMax
      const o = i * 6
      reach[o] = lo.GetX() - m
      reach[o + 1] = lo.GetY() - m
      reach[o + 2] = lo.GetZ() - m
      reach[o + 3] = hi.GetX() + m
      reach[o + 4] = hi.GetY() + m
      reach[o + 5] = hi.GetZ() + m
    }
    const nearby = this.deps.cargo.deckRows(reach)
    const count = nearby?.length ?? this.deps.cargo.boxes.length
    for (let i = 0; i < count; i++) {
      const body = this.deps.cargo.boxes[nearby ? nearby[i]! : i]!.body
      const b = body.GetWorldSpaceBounds()
      const lo = b.mMin
      const x0 = lo.GetX()
      const y0 = lo.GetY()
      const z0 = lo.GetZ()
      const hi = b.mMax
      const x1 = hi.GetX()
      const y1 = hi.GetY()
      const z1 = hi.GetZ()
      for (let o = 0; o < reach.length; o += 6) {
        if (x1 < reach[o]! || x0 > reach[o + 3]! || y1 < reach[o + 1]! || y0 > reach[o + 4]! || z1 < reach[o + 2]! || z0 > reach[o + 5]!) continue
        // A box still awake but at rest is part-way to sleep. Its sleep timer starts again, as a wake's does, or it
        // falls asleep a few steps into the start, having moved less than the sleep test allows.
        if (body.IsActive()) this.deps.bodyInterface.ResetSleepTimer(body.GetID())
        else this.deps.bodyInterface.ActivateBody(body.GetID())
        break
      }
    }
  }
}
