import { expect, it } from 'vitest'
import initContacts from './contactModule'
import type { PackageManifest } from '../core/parts/partPackage'
import { SCENE_VERSION, type PartInstance, type SceneJSON } from '../core/types'
import { validateScene } from '../core/scene/scene'
import { buildPackage } from './buildPackage'
import { nativeScene } from './nativeScene'
import { readWorldPacket } from './nativeWorldFrame'
import { worldCatalog } from './webWorld'
import { shippedParts } from './shippedParts.node'
import { SimWorld } from './world'
import { openWorld } from './worldModule'

// One station with each zone effect, run by the Rust world a project runs in and by the reference runner that legacy
// projects and part tests use. Both have to give the same readings on the same steps.
const HZ = 60
const Contacts = await initContacts()

const station: PackageManifest = {
  id: 'test.station', name: 'Station', materials: [{ id: 'film', color: [0.1, 0.2, 0.3] }],
  geometry: {
    kind: 'rig', joints: [], links: [
      { name: 'field', shape: { kind: 'frame' }, offset: [0, 0.6, 0], zone: { size: [1, 1.2, 1] } },
      { name: 'side', shape: { kind: 'frame' }, offset: [3, 0.6, 0], zone: { size: [1, 1.2, 1] } },
    ],
  },
}

const SCRIPT = `oip Station {
  param pallet: string = "oip.pallet";
  param jar: string = "test.jar" { product: true };
  param seen: string = "seen";
  input mark: bool = "Mark";
  input join: bool = "Join";
  input dress: bool = "Dress";
  input swap: bool = "Swap";
  input top: real = "Top";
  output count: int = "Count";
  output pallets: int = "Pallets";
  output boxes: int = "Boxes";
  output marked: int = "Marked";
  output age: real = "Age";
  output jars: int = "Jars";
  output capped: int = "Capped";
  param cap: string = "capped";
  component zoneSensor { zone: "field", countTagParam: "count", ageTagParam: "age" };
  component zoneSensor { zone: "field", productParam: "pallet", countTagParam: "pallets" };
  component zoneSensor { zone: "field", cargo: "box", countTagParam: "boxes" };
  component zoneSensor { zone: "field", markParam: "seen", countTagParam: "marked" };
  component zoneSensor { zone: "side", productParam: "jar", countTagParam: "jars" };
  component zoneSensor { zone: "side", markParam: "cap", countTagParam: "capped" };
  component zoneMark { zone: "field", markParam: "seen", enableTagParam: "mark" };
  component zoneJoin { zone: "field", enableTagParam: "join" };
  component zoneDress { zone: "field", material: "film", enableTagParam: "dress", topTagParam: "top" };
  component zoneProduct { zone: "side", productParam: "jar", enableTagParam: "swap" };
}`

const cargo = (id: string, packageId: string, position: [number, number, number], params = {}): PartInstance =>
  ({ id, type: 'part', packageId, position, rotationY: 0, params })
const size = { length: 0.4, width: 0.4, height: 0.4 }

type Film = Readonly<{ min: readonly number[]; max: readonly number[] }>
type Row = { tags: Record<string, unknown>; films: Film[] }
const NAMES = ['Count', 'Pallets', 'Boxes', 'Marked', 'Age', 'Jars', 'Capped']

/** which inputs are on from each step */
const PLAN: [number, Record<string, boolean | number>][] = [
  [0, { Mark: false, Join: false, Dress: false, Swap: false, Top: 0 }],
  [20, { Mark: true, Join: false, Dress: false, Swap: false, Top: 0 }],
  [25, { Mark: false, Join: true, Dress: false, Swap: true, Top: 0 }],
  [30, { Mark: false, Join: true, Dress: true, Swap: false, Top: 0.3 }],
  [35, { Mark: false, Join: false, Dress: true, Swap: false, Top: 0.45 }],
  [40, { Mark: false, Join: false, Dress: true, Swap: false, Top: 0.2 }],
]
const STEPS = 45

function scene(behavior: string): SceneJSON {
  const jar = buildPackage({ id: 'test.jar', name: 'Jar', geometry: { kind: 'cargo', cargoKind: 'box', size: { length: 0.2, width: 0.3, height: 0.1 } } },
    'oip Jar { passive; param capped: bool = true { attribute: true }; }')
  const checked = validateScene({ version: SCENE_VERSION, packages: [buildPackage(station, behavior), jar, ...shippedParts().filter(p => p.id === 'oip.box' || p.id === 'oip.pallet')], parts: [
    cargo('s', 'test.station', [0, 0, 0]),
    cargo('pallet', 'oip.pallet', [0, 0.0675, 0]),
    cargo('carton', 'oip.box', [0, 0.335, 0], size),
    cargo('loose', 'oip.box', [3, 0.2, 0], size),
  ] })
  if (!checked.ok) throw Error(checked.errors.join('\n'))
  return checked.scene
}

const row = (tags: Record<string, unknown>, films: readonly Film[]): Row => ({
  tags: Object.fromEntries(NAMES.map(name => [name, tags[name]])),
  films: films.map(({ min, max }) => ({ min: [...min], max: [...max] })),
})

function reference(scene: SceneJSON): Row[] {
  const world = new SimWorld(Contacts, scene)
  const rows: Row[] = []
  for (let i = 0; i < STEPS; i++) {
    const inputs = PLAN.find(([at]) => at === i)?.[1]
    if (inputs) {
      world.setBehaviorDrivenTags(Object.keys(inputs))
      world.setBehaviorInputTags(inputs)
    }
    world.step()
    rows.push(row(world.frame().tags?.s ?? {}, world.frame().dressings ?? []))
  }
  return rows
}

async function rust(scene: SceneJSON): Promise<Row[]> {
  let now = 0
  let ready = false
  const tags: Record<string, unknown> = {}
  let films: Row['films'] = []
  const world = await openWorld((bytes) => {
    const { message } = readWorldPacket(bytes)
    if (message.type === 'ready') ready = true
    Object.assign(tags, message.tags?.s, message.recordPatches?.tags?.set?.s)
    if (message.dressings) films = message.dressings
    if (message.dressingsPatch) {
      films.length = message.dressingsPatch.length
      for (const [i, film] of message.dressingsPatch.changed) films[i] = film
    }
  }, () => now)
  world.catalog(await worldCatalog())
  world.send({ type: 'compile', scene: nativeScene(scene, true), hz: HZ, commands: [] })
  expect(ready).toBe(true)
  const rows: Row[] = []
  for (let i = 0; i < STEPS; i++) {
    const inputs = PLAN.find(([at]) => at === i)?.[1]
    if (inputs) {
      world.send({ type: 'setDrivenTags', tags: Object.keys(inputs) })
      world.send({ type: 'setTags', tags: inputs })
    }
    now = (i + 1) * 1000 / HZ + 0.1
    world.pump()
    rows.push(row(tags, films))
  }
  return rows
}

it('gives the same zone readings and dressings in the Rust world and the reference runner', async () => {
  const native = await rust(scene(SCRIPT))
  // The pallet and its carton stand in one zone, a loose carton in the other.
  expect(native[10]!.tags).toMatchObject({ Count: 2, Pallets: 1, Boxes: 1, Marked: 0, Jars: 0, Capped: 0 })
  expect(native[10]!.tags.Age).toBeCloseTo(2 * 10 / HZ, 9)
  // Marked on step 20 and swapped on step 25: a sensor reads each one step later.
  expect(native.findIndex(r => r.tags.Marked === 2)).toBe(21)
  expect(native.findIndex(r => r.tags.Jars === 1)).toBe(26)
  expect(native[26]!.tags.Capped).toBe(1)
  // The film stops 0.3 m and then 0.45 m above the floor, measured from the pallet's centre, and does not come down.
  for (const [step, top] of [[34, 0.3], [39, 0.45], [44, 0.45]] as const)
    expect(native[step]!.films[0]!.max[1]).toBeCloseTo(top - 0.0675, 3)

  const other = reference(scene(SCRIPT))
  for (const [step, expected] of native.entries()) {
    const { tags, films } = other[step]!
    for (const name of NAMES) expect(Number(tags[name]), `${name} on step ${step}`).toBeCloseTo(Number(expected.tags[name]), 9)
    expect(films.length, `dressings on step ${step}`).toBe(expected.films.length)
    for (const [i, film] of films.entries()) for (const side of ['min', 'max'] as const) for (let k = 0; k < 3; k++)
      expect(film[side][k], `${side} ${k} on step ${step}`).toBeCloseTo(expected.films[i]![side][k]!, 4)
  }
})
