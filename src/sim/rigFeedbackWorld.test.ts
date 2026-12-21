import initContacts from './contactModule'
import { afterEach, describe, expect, it } from 'vitest'
import { SCENE_VERSION } from '../core/types'
import type { SdkPart, SceneJSON } from '../core/types'
import { clearPackages, registerPackage, unregisterPackage } from '../core/parts/partRegistry'
import { validateScene } from '../core/scene/scene'
import { buildPackage } from './buildPackage'
import { SimWorld } from './world'

// End-to-end test of closed-loop rig feedback at the host seam (world.tickBehaviors ↔ RigDriver.drive):
// a behavior commands joints/grippers, the host applies them (clamp to limits / grab cargo), and feeds
// the host-applied state back as ctx.measured next tick (the read half of the command bags).

const Contacts = await initContacts()

function part(id: string, packageId: string, pos: [number, number, number] = [0, 0, 0]): SdkPart {
  return { id, type: 'part', packageId, position: pos, rotationY: 0, params: {} } as SdkPart
}

function scene(parts: SdkPart[]): SceneJSON {
  return { version: SCENE_VERSION, parts }
}

describe('joint feedback (world end-to-end)', () => {
  let world: SimWorld | null = null
  afterEach(() => {
    world?.dispose()
    world = null
    unregisterPackage('test.jointfb')
  })

  // Commands j1 well beyond its +1 limit and echoes the host's applied (clamped) feedback onto a tag.
  const PUSH_PAST_LIMIT = `
    definePart({
      joints: ['j1'],
      step(ctx) {
        ctx.joints.j1 = 5.0 // command past the +1 limit - the command bag is unclamped
        ctx.writeNumber('pos', ctx.measured.joints.j1) // read the host-applied (clamped) pose
      },
    })`

  function setup(script = PUSH_PAST_LIMIT, parts = [part('p', 'test.jointfb')]): SimWorld {
    registerPackage(
      buildPackage(
        {
          id: 'test.jointfb',
          name: 'JointFb',
          geometry: {
            kind: 'rig',
            links: [
              { name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] },
              { name: 'arm', parent: 'base', shape: { kind: 'box', size: [0.1, 0.1, 0.1] }, offset: [0, 0.2, 0] },
            ],
            joints: [{ name: 'j1', link: 'arm', type: 'revolute', axis: [0, 1, 0], min: -1, max: 1 }],
          },
        },
        script,
      ),
    )
    world = new SimWorld(Contacts, scene(parts))
    return world
  }

  it('wakes a parked rig after removing the rig ahead of it', () => {
    const arm = part('arm', 'test.jointfb')
    const w = setup(`definePart({
      joints: ['j1'],
      react(ctx) {
        if (ctx.readTag('Move')) ctx.joints.j1 = 0.5
        ctx.writeNumber('pos', ctx.measured.joints.j1)
      }
    })`, [part('first', 'test.jointfb', [2, 0, 0]), arm])
    for (let i = 0; i < 6; i++) w.step()
    w.updateScene(scene([arm]))
    w.setBehaviorInputTags({ Move: true })
    w.step()
    w.step()
    expect(w.frame().tags?.arm?.pos).toBe(0.5)
  })

  it('feeds back the host-clamped joint pose, not the (over-limit) command', () => {
    const w = setup()
    // first tick: no feedback yet → measured reads the declared rest value (0), not the commanded 5
    w.step()
    expect(w.frame().tags?.['p']?.pos).toBe(0)
    // second tick: the host clamped the +5 command to the joint's +1 limit during FK and fed it back
    w.step()
    expect(w.frame().tags?.['p']?.pos).toBe(1)
  })
})

describe('grip feedback (world end-to-end)', () => {
  let world: SimWorld | null = null
  afterEach(() => {
    world?.dispose()
    world = null
    unregisterPackage('test.gripfb')
  })

  // Always commands the gripper shut, and echoes whether the host actually caught cargo onto a tag.
  const ALWAYS_GRAB = `
    definePart({
      grippers: ['hand'],
      step(ctx) {
        ctx.grips.hand = true // command shut every tick - the command bag says "closed" regardless
        ctx.writeTag('holding', ctx.measured.grips.hand) // read whether cargo is ACTUALLY held
      },
    })`

  function setup(): SimWorld {
    registerPackage(
      buildPackage(
        {
          id: 'test.gripfb',
          name: 'GripFb',
          geometry: {
            kind: 'rig',
            links: [
              { name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] },
              { name: 'hand', parent: 'base', shape: { kind: 'box', size: [0.2, 0.2, 0.2] }, offset: [0, 0.5, 0] },
            ],
            joints: [],
          },
        },
        ALWAYS_GRAB,
      ),
    )
    world = new SimWorld(Contacts, scene([part('g', 'test.gripfb')]))
    return world
  }

  it('reads false when the gripper closes on empty space (command shut, caught nothing)', () => {
    const w = setup()
    w.step() // commands hand shut; no cargo in reach → grabs nothing
    expect(w.frame().tags?.['g']?.holding).toBe(false)
    w.step() // feedback from the empty close is still false
    expect(w.frame().tags?.['g']?.holding).toBe(false)
  })

  it('reads true once the host actually grabs cargo in reach (successful pick)', () => {
    const w = setup()
    // a box sitting at the gripper link's world pose ([0,0.5,0]) - within grab reach
    w.spawnBoxAt(0, 0.5, 0, 0.1, 0.1, 0.1)
    // tick 1: command shut → host grabs the box this tick (feedback not visible until next tick)
    w.step()
    expect(w.frame().tags?.['g']?.holding).toBe(false)
    // tick 2: the host reports the gripper is carrying cargo → measured.grips.hand reads true
    w.step()
    expect(w.frame().tags?.['g']?.holding).toBe(true)
  })

  it('reports a taken load on a parked hand and waits for an open command', () => {
    const w = setup()
    w.spawnBoxAt(0, 0.5, 0, 0.1, 0.1, 0.1)
    for (let i = 0; i < 8; i++) w.step()
    expect(w.frame().tags?.['g']?.holding).toBe(true)
    w.releaseBody(w.frame().ids[0]!)
    w.spawnBoxAt(0.24, 0.5, 0, 0.05, 0.05, 0.05)
    for (let i = 0; i < 8; i++) w.step()
    expect(w.frame().tags?.['g']?.holding).toBe(false)
  })

  it('can take another load after the last held body leaves the world', () => {
    const w = setup()
    w.spawnBoxAt(0, 0.5, 0, 0.1, 0.1, 0.1)
    for (let i = 0; i < 8; i++) w.step()
    expect(w.frame().tags?.['g']?.holding).toBe(true)
    w['removeBox'](0)
    w.step()
    w.step()
    expect(w.frame().tags?.['g']?.holding).toBe(false)
    w.spawnBoxAt(0, 0.5, 0, 0.1, 0.1, 0.1)
    w.step()
    w.step()
    expect(w.frame().tags?.['g']?.holding).toBe(true)
  })
})

describe('gripper grab reach - RigLink.grip?.radius (world end-to-end)', () => {
  let world: SimWorld | null = null
  afterEach(() => {
    world?.dispose()
    world = null
    unregisterPackage('test.gripreach')
  })

  // Always commands the gripper shut; echoes whether the host actually caught cargo (measured feedback).
  const ALWAYS_GRAB = `
    definePart({
      grippers: ['hand'],
      step(ctx) {
        ctx.grips.hand = true
        ctx.writeTag('holding', ctx.measured.grips.hand)
      },
    })`

  // A transform-only 'frame' gripper (like the robots' grab points) has zero half-extents, so its effective
  // reach is exactly the declared grabRadius, or the host's 0.2 m default without one. The robot manipulators
  // grab through much larger pickup volumes (0.45 m suction spheres, the AGV's fork box); grabRadius is how a
  // rig declares that reach.
  function setup(grabRadius?: number): SimWorld {
    registerPackage(
      buildPackage(
        {
          id: 'test.gripreach',
          name: 'GripReach',
          geometry: {
            kind: 'rig',
            links: [
              { name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] },
              { name: 'hand', parent: 'base', shape: { kind: 'frame' }, offset: [0, 0.5, 0], ...(grabRadius !== undefined ? { grip: { radius: grabRadius } } : {}) },
            ],
            joints: [],
          },
        },
        ALWAYS_GRAB,
      ),
    )
    world = new SimWorld(Contacts, scene([part('g', 'test.gripreach')]))
    return world
  }

  // the box's OBB surface sits ~0.45 m from the gripper: outside the 0.2 default, inside a 0.6 grabRadius
  const BOX_AT = [0.5, 0.5, 0] as const

  it('a declared grabRadius extends the grab reach', () => {
    const w = setup(0.6)
    w.spawnBoxAt(BOX_AT[0], BOX_AT[1], BOX_AT[2], 0.1, 0.1, 0.1)
    w.step() // grab resolves this tick…
    w.step() // …feedback reads back the next
    expect(w.frame().tags?.['g']?.holding).toBe(true)
  })

  it('without grabRadius the reach stays at the 0.2 m default (the same box is out of reach)', () => {
    const w = setup()
    w.spawnBoxAt(BOX_AT[0], BOX_AT[1], BOX_AT[2], 0.1, 0.1, 0.1)
    w.step()
    w.step()
    expect(w.frame().tags?.['g']?.holding).toBe(false)
  })
})

// A rig part saved without one of its size params is drawn at the param's default (render/parts/sdk/rig.ts resolves
// its params before sizing the links), so its bodies must be built at that default too, or it looks one size and
// collides at another. The fixture's slab is 1 m long as authored, and its `length` param defaults to 3 m. A box
// dropped 1.2 m along it lands on the 3 m slab, and falls past a 1 m one.
describe("a rig part's bodies take its default-resolved params", () => {
  afterEach(() => clearPackages())

  function slabPkg() {
    return buildPackage(
      {
        id: 'acme.slab',
        name: 'Slab',
        geometry: {
          kind: 'rig',
          links: [{ name: 'slab', shape: { kind: 'box', size: [1, 0.1, 1], sizeParams: [{ axis: 0, param: 'length' }] }, offset: [0, 0.5, 0] }],
          joints: [],
          bounds: { length: 3, width: 1, top: 0.55 },
        },
      },
      "definePart({ params: { length: { type: 'number', default: 3, min: 0.5, max: 6 } }, step() {} })",
    )
  }

  /** the height a box dropped above the slab at local x settles at, for the given instance params */
  function settledY(params: Record<string, number>, x: number): number {
    clearPackages()
    const res = validateScene({
      version: SCENE_VERSION,
      packages: [slabPkg()],
      parts: [{ id: 'cp_1', type: 'part', packageId: 'acme.slab', position: [0, 0, 0], rotationY: 0, params }],
    })
    if (!res.ok) throw new Error(JSON.stringify(res))
    // loading a scene fills in a part's missing params, so hand the sim the part as given: the way a part reaches it
    // without a load (one placed before its package gained the param, a script, a test)
    const w = new SimWorld(Contacts, { ...res.scene, parts: res.scene.parts.map((p) => ({ ...p, params })) as typeof res.scene.parts })
    try {
      w.spawnBoxAt(x, 1, 0, 0.1, 0.1, 0.1)
      for (let i = 0; i < 120; i++) w.step()
      return w.frame().positions[1]!
    } finally { w.dispose() }
  }

  it('a missing size param builds the collider at its default, where the part is drawn', () => {
    // the slab's top is at 0.55: a box resting on it sits at 0.65, one on the floor at 0.1
    expect(settledY({ length: 3 }, 1.2)).toBeCloseTo(0.65, 1)
    expect(settledY({}, 1.2)).toBeCloseTo(0.65, 1)
    // the control: a slab set 1 m long really is 1 m long, and the box falls past it
    expect(settledY({ length: 1 }, 1.2)).toBeLessThan(0.2)
  })
})
