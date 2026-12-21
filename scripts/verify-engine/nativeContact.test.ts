import { execFileSync } from 'node:child_process'
import { it, expect } from 'vitest'
import { PARCEL_TRIANGLES, PARCEL_VERTICES, parcelRestPositions } from '../../src/core/parcelMesh'
import { createSoftParcel, readSoftParcel } from '../../src/sim/softParcel'
import initContacts from '../../src/sim/contactModule'
import { RigidWorld, type BodySpec } from '../../src/sim/rigidWorld'

for (const scenario of ['stack', 'queue', 'drop']) it.runIf(process.env.OIP_KERNEL_NATIVE)(
  'matches native ' + scenario + ' poses and velocities bit for bit', async () => {
  const queue = scenario === 'queue'
  const native = execFileSync('engine/target/release/examples/contact_trace' + (process.platform === 'win32' ? '.exe' : ''), [scenario])
  const w = new RigidWorld(await initContacts())
  const box: BodySpec = {
    kind: 'dynamic', shape: [{ kind: 'box', half: [0.2, 0.2, 0.2] }], mass: 1,
    position: [0, 0.4, 0], rotation: [0, 0, 0, 1], friction: 0.6,
  }
  const belts = (queue ? [-2, 2] : [0]).map(x =>
    w.add({ ...box, kind: 'fixed', position: [x, -0.05, 0], shape: [{ kind: 'box', half: [queue ? 2 : 4, 0.05, 1] }] }))
  const cases = queue ? [-.81, -.405, 0, .405, .81].map(x => w.add({ ...box, position: [x, .205, 0] }))
    : scenario === 'drop' ? [-2.4, 3.25].map(x => w.add({ ...box, position: [x, .2, 0] }))
    : [w.add(box), w.add({ ...box, position: [0.1, 0.83, 0] })]
  const tool = queue && w.add({ ...box, kind: 'kinematic', position: [.1, .25, .35], shape: [{ kind: 'box', half: [.1, .12, .05] }] })
  w.reserveDrives(belts.length)
  for (const [i, belt] of belts.entries()) {
    w.deck(belt.id, i, 1)
    const drive = w.editDrive(i)
    drive[8] = 1
    if (queue) {
      drive[1] = i === 0 ? .6 : -.6
      drive[10] = 1
    }
  }
  let offset = 0
  for (let tick = 0; tick < 360; tick++) {
    if (tool) {
      if (tick === 180) w.editDrive(1)[1] = .6
      if (tick === 210) w.move(tool.id, [.1, .25, .22], box.rotation)
    } else w.editDrive(0)[1] = tick < 180 ? 1 : -1
    expect(w.step(1 / 120)).toBe(0)
    if (scenario === 'drop' && tick === 60) expect(w.transported).toBe(2)
    if (scenario === 'drop' && tick === 359) {
      expect(w.transported).toBe(1)
      expect(w.state(cases[1]!.id)[1]).toBeLessThan(-1)
    }
    if (queue && tick === 179) expect(w.transported).toBe(5)
    if (queue && tick === 210) expect(w.transported).toBeLessThan(5)
    for (const body of cases) {
      const state = w.state(body.id)
      const bits = new Uint32Array(state.buffer, state.byteOffset, 13)
      for (let i = 0; i < 13; i++, offset += 4) {
        if (native.readUInt32LE(offset) !== bits[i]) {
          throw Error(`tick ${tick}, body ${body.id}, column ${i}, native ${native.readFloatLE(offset)}, Wasm ${state[i]}`)
        }
      }
    }
  }
  expect(offset).toBe(native.length)
  w.dispose()
})

it.runIf(process.env.OIP_KERNEL_NATIVE)('matches every vertex through a press and release bit for bit', async () => {
  const half = [.3, .15, .2] as const
  const positions = parcelRestPositions(half)
  const path = Float32Array.from({ length: 240 }, (_, i) => .5 - .002 * Math.min(i, 240 - i, 102))
  const data = new Float32Array(2 + positions.length + PARCEL_TRIANGLES.length + path.length)
  const fields = new Uint32Array(data.buffer)
  fields[0] = PARCEL_VERTICES
  data.set(positions, 1)
  fields[1 + positions.length] = PARCEL_TRIANGLES.length / 3
  fields.set(PARCEL_TRIANGLES, 2 + positions.length)
  data.set(path, data.length - path.length)
  const native = execFileSync('engine/target/release/examples/contact_trace' + (process.platform === 'win32' ? '.exe' : ''),
    ['press'], { input: new Uint8Array(data.buffer) })

  const w = new RigidWorld(await initContacts())
  try {
    const box: BodySpec = { kind: 'fixed', position: [0, -.05, 0], rotation: [0, 0, 0, 1],
      shape: [{ kind: 'box', half: [4, .05, 4] }], friction: .3 }
    w.add(box)
    const bag = createSoftParcel(w, half, 2, [0, .25, 0], box.rotation, .2, 1)
    const plate = w.add({ ...box, kind: 'kinematic', position: [0, .5, 0], shape: [{ kind: 'box', half: [.5, .08, .5] }] })
    const bits = new Uint32Array(positions.buffer)
    let offset = 0
    for (const [i, height] of path.entries()) {
      w.move(plate.id, [0, height, 0], box.rotation)
      expect(w.step(1 / 120)).toBe(0)
      readSoftParcel(bag, positions)
      for (let j = 0; j < bits.length; j++, offset += 4) {
        if (native.readUInt32LE(offset) !== bits[j]) {
          throw Error(`tick ${i}, coordinate ${j}, native ${native.readFloatLE(offset)}, Wasm ${positions[j]}`)
        }
      }
    }
    expect(offset).toBe(native.length)
  } finally { w.dispose() }
})
