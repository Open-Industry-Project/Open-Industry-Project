import initContacts from '../../src/sim/contactModule'
import type { SimWorld } from '../../src/sim/world'

/** Both timed worlds use the installed Contacts module. Only the untimed run
 * checks each published beam against an independent TypeScript cast. */
export async function sensorModule() {
  const contacts = await initContacts()
  function attach(world: SimWorld, check: boolean) {
    const sensors = world['sensors']
    const native = sensors.native
    if (!native) throw Error('Production sensor kernel is disabled')
    const stats = { native: 0 }
    const cast = native.cast.bind(native)
    if (check) Object.defineProperty(native, 'cast', {
      configurable: true,
      value(...args: Parameters<typeof cast>) {
        const [e, hit] = args
        const expected = sensors.castBeam(e.origin, e.dir, e.range)
        const box = sensors.lastBeamHit.box
        const result = cast(...args)
        stats.native++
        if (hit.box !== box || expected.distance !== result.distance || expected.hit !== result.hit)
          throw Error('Sensor mismatch at step ' + world.stepCount)
        return result
      },
    })
    return { stats, dispose() { if (check) Reflect.deleteProperty(native, 'cast') } }
  }
  return { contacts, attach }
}
