import { expect, it } from 'vitest'
import { buildPackage } from './buildPackage'
import { currentBehavior } from '../core/robot/savedRobot'
import { parseUrdf } from '../core/urdf'
import { urdfToRig } from '../core/urdfRig'
import { instantiatePartScript } from '../core/parts/partScript'
import { PACKAGE_FORMAT, type PartPackage } from '../core/parts/partPackage'
import { isOipScript } from '../core/parts/oipSource'
import { sdkLevelOf } from '../core/parts/partSdk'
import { upgradeStoredPackage } from '../core/parts/partUpgrade'
import { robotParams } from '../core/robot/robotPart'

// Robots saved before the import wrote OIP Script hold this generated JavaScript.
const rig = urdfToRig(parseUrdf(`<robot name="mini">
  <link name="base"/><link name="arm"/><link name="tool0"/><link name="finger"/>
  <joint name="yaw" type="revolute"><parent link="base"/><child link="arm"/><axis xyz="0 0 1"/><limit lower="-3" upper="3"/></joint>
  <joint name="reach" type="prismatic"><parent link="arm"/><child link="tool0"/><axis xyz="1 0 0"/><limit lower="0" upper="0.2"/></joint>
  <joint name="jaw" type="prismatic"><parent link="tool0"/><child link="finger"/><axis xyz="0 1 0"/><limit lower="0" upper="0.03"/></joint>
</robot>`), { drawn: new Set() })
const joints = rig.robot!.joints!.map((n) => rig.geometry.joints.find((j) => j.name === n)!)

type Specs = Record<string, Record<string, unknown>>
const generated = (params: Specs, step = 'ctx.robot.step()'): string => [
  '// mini - a robot. The controller is the app\'s.',
  'definePart({',
  '  joints: ["yaw","reach","jaw"],',
  '  grippers: ["tool0"],',
  `  robot: ${JSON.stringify(rig.robot)},`,
  `  params: ${JSON.stringify(params, null, 2).replace(/\n/g, '\n  ')},`,
  '  step(ctx) {',
  `    ${step}`,
  '  },',
  '})',
  '',
].join('\n')
const now = robotParams(joints) as unknown as Specs

/** A robot saved before a step had a fifth value, joints had their own speeds or a move could be a line. */
function early(): Specs {
  const { jointSpeeds: _s, lineSpeed: _l, pattern: _p, ...rest } = structuredClone(now)
  rest.jobs = { ...rest.jobs, arity: 4, default: [[1, 1, 0, 0]], program: { names: 'jobNames', ops: [] } }
  rest.speed!.default = 75
  rest.executeTag!.default = 'Go'
  return rest
}

it('turns a saved robot into the script its import writes now, with its settings', () => {
  const stored = { format: PACKAGE_FORMAT, id: 'user.mini', name: 'mini', geometry: rig.geometry, params: early(), behavior: generated(early()), sdk: { level: 40, of: 'x' } } as unknown as PartPackage
  const { pkg, repairs } = upgradeStoredPackage(stored)
  expect(repairs).toEqual([])
  expect(isOipScript(pkg.behavior)).toBe(true)
  const { def, error } = instantiatePartScript(pkg.behavior)
  expect(error).toBe('')
  expect(def!.robot).toEqual(rig.robot)
  // what the load wrote without compiling is what the compiler reads
  expect(pkg.params).toEqual(def!.params)
  expect(buildPackage({ id: pkg.id, name: pkg.name, geometry: pkg.geometry }, pkg.behavior).params).toEqual(pkg.params)
  const params = pkg.params as unknown as Specs
  expect([params.speed!.default, params.executeTag!.default, params.jobs!.default]).toEqual([75, 'Go', [[1, 1, 0, 0, 0]]])
  expect(new Set(Object.keys(params))).toEqual(new Set(Object.keys(now)))
  expect(sdkLevelOf(pkg)).toBeDefined()
  expect(upgradeStoredPackage(pkg).pkg).toBe(pkg)
})

it('leaves a script someone edited as it is', () => {
  const extra = { ...now, speed: { ...now.speed, visibleWhen: { param: 'jobNames', is: 'a' } } }
  for (const source of [generated(now, 'ctx.robot.step({ hold: true })'), generated(extra), generated(now).replace('"yaw","reach","jaw"', '"yaw"'), 'definePart({ step(ctx) { ctx.robot.step() } })'])
    expect(currentBehavior(source)).toBe(source)
})
