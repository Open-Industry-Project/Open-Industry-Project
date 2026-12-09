import { describe, expect, it } from 'vitest'
import type { SdkPart } from '../core/types'
import type { PackageManifest, PartPackage } from '../core/parts/partPackage'
import { FRAME_WALL_THICKNESS } from '../core/types'
import { createSdkPart } from '../core/scene/scene'
import { registerPackage } from '../core/parts/partRegistry'
import { partPortsOf } from '../core/parts/partPorts'
import { computeSceneOpenings } from '../core/guards/guardOpenings'
import { joinPort } from '../core/snap/snapConveyor'
import { findSnap } from '../core/snap/snapFeatures'
import { buildPackage } from './buildPackage'

// The shipped chain transfer declares its side exit as a port. A take-away conveyor dropped near it joins the port:
// centred on the chains, square to them, its receiving end outside the host's frame wall. Away from the transfer the
// same conveyor still merges onto the host's flank where it is.

const RIGS = import.meta.glob('../../examples/parts/*/rig.json', { eager: true, import: 'default' }) as Record<string, PackageManifest>
const BEHAVIORS = import.meta.glob('../../examples/parts/*/behavior.ts', { eager: true, query: '?raw', import: 'default' }) as Record<string, string>
function loadPkg(dir: string): PartPackage {
  const manifest = RIGS[`../../examples/parts/${dir}/rig.json`]
  const behavior = BEHAVIORS[`../../examples/parts/${dir}/behavior.ts`]
  if (!manifest || behavior === undefined) throw new Error(`no committed part at examples/parts/${dir}`)
  const pkg = buildPackage(manifest, behavior.replace(/\r\n/g, '\n'))
  registerPackage(pkg)
  return pkg
}
const ROLLER = loadPkg('roller-conveyor')
const TRANSFER = loadPkg('chain-transfer')

const WIDTH = 0.9
const DECK = 0.75
const TRANSFER_X = 1

function host(): SdkPart {
  const p = createSdkPart(ROLLER, 'host', [0, DECK, 0], 0)
  Object.assign(p.params, { length: 6, width: WIDTH, speed: 0.5, standHeight: DECK, leftGuard: true, rightGuard: true })
  return p
}
/** the transfer seated in the host's bed by its own snap, as a drop puts it */
function seatedTransfer(h: SdkPart): SdkPart {
  const t = createSdkPart(TRANSFER, 'xfer', [TRANSFER_X, DECK, 0], 0)
  const c = findSnap(t, { position: [TRANSFER_X, DECK, 0], rotationY: 0 }, [h])
  expect(c).not.toBeNull()
  t.position = c!.pose.position
  t.rotationY = c!.pose.rotationY
  Object.assign(t.params, c!.paramOverrides ?? {})
  return t
}
/** a 2 m take-away lane lying along Z, its near end `off` metres out from the host's -Z frame wall */
function lane(x: number, off: number, rotationY: number): SdkPart {
  const p = createSdkPart(ROLLER, 'lane', [x, DECK, -(WIDTH / 2 + FRAME_WALL_THICKNESS + off + 1)], rotationY)
  Object.assign(p.params, { length: 2, width: 0.6, speed: 0.5, standHeight: DECK })
  return p
}
const drop = (mover: SdkPart, others: SdkPart[]) => findSnap(mover, { position: mover.position, rotationY: mover.rotationY }, others)

describe('the chain transfer\'s side port', () => {
  it('is on the host bed\'s edge at roller height, facing out the side the chains carry to', () => {
    const h = host()
    const t = seatedTransfer(h)
    const [port] = partPortsOf(t)
    expect(port?.name).toBe('side')
    expect(port!.x).toBeCloseTo(t.position[0], 6)
    expect(port!.z).toBeCloseTo(-WIDTH / 2, 6)
    expect(port!.y).toBeCloseTo(DECK, 6)
    expect([port!.outX, port!.outZ].map((v) => +v.toFixed(6))).toEqual([0, -1])
    expect(port!.flow).toBe('out')
  })

  it('takes a lane dropped near it: centred on the chains, receiving end outside the frame wall', () => {
    const h = host()
    const t = seatedTransfer(h)
    // 0.2 m along the host from the transfer and 0.1 m out from the wall: a flank merge would be the shorter move
    const mover = lane(t.position[0] + 0.2, 0.1, Math.PI / 2)
    const c = drop(mover, [h, t])
    expect(c?.targetId).toBe('xfer')
    expect(c?.join).toBe('back -> port:side')
    expect(c!.pose.position[0]).toBeCloseTo(t.position[0], 6)
    expect(c!.pose.position[2]).toBeCloseTo(-(WIDTH / 2 + FRAME_WALL_THICKNESS + 1), 6)
    // the joined lane still opens the host's guard where it stands
    const joined = { ...mover, position: c!.pose.position, rotationY: c!.pose.rotationY } as SdkPart
    const openings = computeSceneOpenings([h, t, joined]).get('host')
    expect((openings?.left.length ?? 0) + (openings?.right.length ?? 0)).toBe(1)
  })

  it('does not take a lane\'s discharging end: cargo leaves the transfer here', () => {
    const h = host()
    const t = seatedTransfer(h)
    // the same lane turned end for end, so its front end faces the host
    const c = drop(lane(t.position[0] + 0.2, 0.1, -Math.PI / 2), [h, t])
    expect(c?.join).not.toMatch(/port:/)
  })

  it('leaves a lane further along the host on the flank, where it is', () => {
    const h = host()
    const t = seatedTransfer(h)
    const mover = lane(t.position[0] + 1.2, 0.1, Math.PI / 2)
    const c = drop(mover, [h, t])
    expect(c?.targetId).toBe('host')
    expect(c?.join).toMatch(/flank:/)
    expect(c!.pose.position[0]).toBeCloseTo(mover.position[0], 6)
  })

  it('is joined by name from anywhere', () => {
    const h = host()
    const t = seatedTransfer(h)
    const mover = lane(-2, 3, 0)
    const c = joinPort(mover, { position: mover.position, rotationY: mover.rotationY }, t, 'side')
    expect(c?.join).toBe('back -> port:side')
    expect(c!.pose.position[0]).toBeCloseTo(t.position[0], 6)
    expect(c!.pose.position[2]).toBeCloseTo(-(WIDTH / 2 + FRAME_WALL_THICKNESS + 1), 6)
    expect(joinPort(mover, { position: mover.position, rotationY: 0 }, t, 'nowhere')).toBeNull()
  })
})
