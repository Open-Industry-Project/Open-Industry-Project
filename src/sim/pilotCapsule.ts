// The walking pilot's body in the physics world: a kinematic capsule that follows the pilot's feet so the player can
// shove cargo, and that a photo-eye sees (cargoSensing castBeamRows). Its life is the pilot's, not a part's, so it is
// never filed under a part group. SimWorld owns one and drives it once per step.
import type { Body, RigidWorld } from './rigidWorld'
import { destroyBody, GROUND_FRICTION } from './bodyFactory'
import { PILOT_BODY_HEIGHT, PILOT_BODY_RADIUS } from './cargoSensing'

export class PilotCapsule {
  /** the capsule while piloting, else null; read by the beam casts, written only here */
  body: Body | null = null
  /** its latest target centre (null when not piloting) */
  private target: { x: number; y: number; z: number } | null = null

  constructor(private readonly bodyInterface: RigidWorld) {}

  /**
   * Track the walking pilot with a kinematic capsule so the player's body can
   * shove cargo. `position` is the pilot's feet (null when the pilot leaves: tear
   * the body down). The capsule is created at the first position so it doesn't
   * sweep in from the origin and fling everything in its path; thereafter
   * drive() eases it to the latest target each step.
   */
  set(position: [number, number, number] | null): void {
    if (!position) {
      this.remove()
      return
    }
    // the capsule axis is Y and centred on the body, so its centre sits half the
    // total height above the feet
    const cx = position[0]
    const cy = position[1] + PILOT_BODY_HEIGHT / 2
    const cz = position[2]
    if (!this.body) this.body = this.addCapsule(cx, cy, cz)
    this.target = { x: cx, y: cy, z: cz }
  }

  /** tear the capsule down (the pilot left, or the world is going) */
  remove(): void {
    if (this.body) {
      destroyBody(this.bodyInterface, this.body)
      this.body = null
    }
    this.target = null
  }

  /** kinematic capsule on the moving layer at the pilot's body centre */
  private addCapsule(x: number, y: number, z: number): Body {
    return this.bodyInterface.add({ kind: 'kinematic', position: [x, y, z], rotation: [0, 0, 0, 1], friction: GROUND_FRICTION,
      shape: [{ kind: 'capsule', half: [PILOT_BODY_RADIUS, PILOT_BODY_HEIGHT / 2 - PILOT_BODY_RADIUS, PILOT_BODY_RADIUS] }] })
  }

  /** ease the pilot capsule to its latest target each step so it shoves cargo it meets; `dt` is the step */
  drive(): void {
    if (!this.body || !this.target) return
    const t = this.target
    this.bodyInterface.move(this.body.id, [t.x, t.y, t.z], [0, 0, 0, 1])
  }
}
