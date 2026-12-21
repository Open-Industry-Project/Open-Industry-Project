import { execFileSync } from 'node:child_process'
import { readFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import initContacts from '../../src/sim/contactModule'
import { beamReading, castBeamRows } from '../../src/sim/cargoSensing'
import type { SimWorld } from '../../src/sim/world'


function compile() {
  const path = join(tmpdir(), 'oip-beam-' + process.pid + '.wasm')
  execFileSync('clang', ['--target=wasm32', '-O3', '-nostdlib', '-fno-builtin', '-ffp-contract=off',
    '-Wl,--no-entry,--import-memory,--export=beam,--export=__stack_pointer',
    'scripts/verify-engine/beam.c', '-o', path])
  try { return new WebAssembly.Module(readFileSync(path)) }
  finally { unlinkSync(path) }
}

const query = compile()
export async function beamModule() {
  const contacts = await initContacts()
  const memory = new WebAssembly.Memory({ initial: 2 })
  const wasm = new WebAssembly.Instance(query, { env: { memory } }).exports
  const beam = wasm.beam as (...args: number[]) => number
  function attach(world: SimWorld, check: boolean) {
    const cargo = world['cargo']
    const sensors = world['sensors'] as unknown as { castRows: typeof castBeamRows }
    if (sensors.castRows !== castBeamRows) throw Error('Run with beam.config.mjs')
    // Keep the comparison kernel's stack below the result and row buffers.
    const stack = 65536, ptr = stack + 8
    const sp = wasm.__stack_pointer as WebAssembly.Global
    sp.value = stack
    let capacity = 0, layout = -1, step = -1
    let shapes: Float64Array, rows: Uint32Array, poses: Float32Array, distance: Float64Array
    const stats = { queries: 0, native: 0, hits: 0, shortLists: 0, candidates: 0 }
    sensors.castRows = (origin, dir, range, boxes, snap, near, pilot, hit, prev, parcels) => {
      if (check) stats.queries++
      const n = near ? near.length : boxes.length
      if (pilot || parcels || !n) return castBeamRows(origin, dir, range, boxes, snap, near, pilot, hit, prev, parcels)
      if (boxes.length > capacity) {
        capacity = Math.max(128, boxes.length * 2)
        const extra = ptr + capacity * 64 - memory.buffer.byteLength
        if (extra > 0) memory.grow(Math.ceil(extra / 65536))
        distance = new Float64Array(memory.buffer, stack, 1)
        shapes = new Float64Array(memory.buffer, ptr, 4 * capacity)
        rows = new Uint32Array(memory.buffer, ptr + 32 * capacity, capacity)
        poses = new Float32Array(memory.buffer, ptr + 36 * capacity, 7 * capacity)
        layout = -1
      }
      if (layout !== cargo.listRev) {
        step = -1
        layout = cargo.listRev
        for (let i = 0; i < boxes.length; i++) {
          const b = boxes[i]!
          shapes[4*i] = b.hx
          shapes[4*i+1] = b.hy
          shapes[4*i+2] = b.hz
          shapes[4*i+3] = b.pieces || b.soft ? 1 : 0
        }
      }
      if (step !== world.stepCount) {
        poses.set(snap.subarray(0, boxes.length * 7))
        step = world.stepCount
      }
      const short = near && n <= 4
      if (near && !short) rows.set(near)
      if (check) {
        stats.candidates += n
        if (short) stats.shortLists++
      }
      const i = beam(poses.byteOffset, ptr, near && !short ? rows.byteOffset : 0, n, origin[0], origin[1], origin[2],
        dir[0], dir[1], dir[2], range, stack, short ? near[0]! : -1,
        short && n > 1 ? near[1]! : 0, short && n > 2 ? near[2]! : 0, short && n > 3 ? near[3]! : 0)
      if (i === -2) return castBeamRows(origin, dir, range, boxes, snap, near, pilot, hit, prev, parcels)
      const box = i < 0 ? null : boxes[i]!
      if (check) {
        stats.native++
        if (box) stats.hits++
        const ref = { box: null }
        const expected = castBeamRows(origin, dir, range, boxes, snap, near, pilot, ref, prev)
        if (ref.box !== box || expected.distance !== (box ? distance[0] : range)) throw Error('Beam mismatch at query ' + stats.queries)
      }
      return beamReading(box, distance[0]!, range, hit, prev)
    }
    return {
      stats,
      dispose() {
        sensors.castRows = castBeamRows
      },
    }
  }
  return { contacts, attach }
}
