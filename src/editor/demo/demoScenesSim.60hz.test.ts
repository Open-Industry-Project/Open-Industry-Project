import initContacts from '../../sim/contactModule'
import { expect, it } from 'vitest'
import { CARGO_KIND_BOX, CARGO_KIND_PALLET } from '../../core/frame'
import { conveyorEndsOf } from '../../core/parts/partGeometry'
import { cargoTiltDeg, cargoYawDeg } from '../../core/project/projectProbe'
import { MIN_SIM_HZ, PALLET_SIZE } from '../../core/types'
import { demoProject, LADDER_TIMEOUT_MS, ladderSpec } from './demoAcceptance'
import { CELL, createPlcDemoScene } from './demoScenes'
import { runProjectTest } from '../project/projectTestRunner'

// The demo cell's acceptance ladder at one step rate (demoAcceptance.ts: why each rate is its own file).

const Contacts = await initContacts()

it(`demo cell at ${MIN_SIM_HZ} Hz: feeds, forms, palletizes and puts away, and never drops a case through the floor`, () => {
  const scene = createPlcDemoScene()
  // Read the first layer as each case crosses the seam, before the row stop can straighten it.
  const bed = scene.parts.find((p) => p.name === 'Squaring bed')!
  const exitX = Math.max(...conveyorEndsOf(bed).map((e) => e.x))
  const angles = new Map<number, number>()
  // The truck backs straight out. Check the load on the forks as its centre clears the lane.
  const lane = scene.parts.find((p) => p.name === 'Staging lane')!
  const laneEnd = Math.max(...conveyorEndsOf(lane).map((e) => e.x))
  let picked = false
  const result = runProjectTest(Contacts, demoProject(scene, MIN_SIM_HZ), ladderSpec(scene), {
    onCargo(frame) {
      if (angles.size === 5 && picked) return
      for (let i = 0; i < frame.count; i++) {
        const x = frame.positions[3 * i]!, z = frame.positions[3 * i + 2]!
        if (frame.kinds[i] === CARGO_KIND_PALLET && !picked) {
          const offset = Math.abs(z - lane.position[2])
          if (x < laneEnd || x > laneEnd + 0.1 || offset > 1) continue
          const bottom = frame.positions[3 * i + 1]! - PALLET_SIZE[1] / 2
          expect(bottom).toBeGreaterThan(lane.position[1] + 0.02)
          expect(offset).toBeLessThan(0.02)
          expect(Math.abs(cargoYawDeg(frame, i))).toBeCloseTo(90, 0)
          expect(cargoTiltDeg(frame, i)).toBeLessThan(0.5)
          picked = true
        } else if (frame.kinds[i] === CARGO_KIND_BOX && angles.size < 5) {
          if (x < exitX || x > exitX + 0.1 || Math.abs(z - CELL.bedZ) > CELL.bedWidth / 2) continue
          const id = frame.ids[i]!
          if (!angles.has(id)) angles.set(id, Math.abs(cargoYawDeg(frame, i)))
        }
      }
    },
  })
  // name every rung that broke, not just "false"
  expect(result.checks.filter((c) => !c.ok).map((c) => c.detail)).toEqual([])
  expect(result.ok).toBe(true)
  expect(picked).toBe(true)
  expect([...angles.values()]).toEqual([0, 0, 90, 90, 90].map((deg) => expect.closeTo(deg, 1)))
}, LADDER_TIMEOUT_MS)
