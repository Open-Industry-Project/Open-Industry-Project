import { afterAll, describe, expect, it } from 'vitest'
import { portableMath } from '../core/motionTrig'
import { clearPackages } from '../core/parts/partRegistry'
import { PACKAGE_FORMAT, type PartPackage } from '../core/parts/partPackage'
import { SCENE_VERSION, type PartInstance, type SceneJSON } from '../core/types'
import { compile } from '../plc'
import initContacts from './contactModule'
import { contactFactory } from './engine'
import { PlcGroup } from './plcGroup'
import { reproduce } from './reproduce'
import { RunRecorder } from './runLog'
import { SimWorld } from './world'

const contacts = await initContacts()

function f64Hex(v: number): string {
  const buf = new ArrayBuffer(8)
  new Float64Array(buf)[0] = v
  return '0x' + new BigUint64Array(buf)[0]!.toString(16).padStart(16, '0')
}

function boxPkg(): PartPackage {
  return {
    format: PACKAGE_FORMAT,
    id: 'test.xplat.box',
    name: 'Box',
    params: {
      length: { type: 'number', default: 0.6 },
      height: { type: 'number', default: 0.4 },
      width: { type: 'number', default: 0.4 },
      mass: { type: 'number', default: 10 },
      color: { type: 'color', default: '#ffffff' },
    },
    behavior: 'definePart({ step(){} })',
    geometry: { kind: 'cargo', cargoKind: 'box', size: { length: 0.6, width: 0.4, height: 0.4 } },
  } as unknown as PartPackage
}

function mathBeltPkg(): PartPackage {
  const params = {
    segments: { type: 'numberList', arity: 2, default: [[4, 0]], handle: { kind: 'path', lengthCol: 0, tiltCol: 1 } },
    width: { type: 'number', default: 0.6 },
    height: { type: 'number', default: 0.5 },
  }
  return {
    format: PACKAGE_FORMAT,
    id: 'test.xplat.belt',
    name: 'Math Belt',
    conveyor: { bed: 'path', surface: 'belt' },
    params,
    behavior: `definePart({
      params: ${JSON.stringify(params)},
      step(ctx) {
        var cmd = Number(ctx.tags['DriveCmd'] || 0)
        var t = ctx.simTime + 0.1
        var mod = Math.sin(t) + Math.cos(t * 1.3) + Math.tan(0.4) + Math.log(5.7) + Math.log10(5.7)
          + Math.exp(0.25) + Math.pow(2.0, 0.1) + Math.atan2(t, 1.5) + Math.cbrt(3.0)
          + Math.sinh(0.2) + Math.cosh(0.2) + Math.tanh(0.2) + Math.expm1(0.1) + Math.log1p(0.5) + Math.log2(3.0)
        var speed = 1.0 + 0.05 * (cmd + mod)
        ctx.setSurfaceVelocity({ x: ctx.forward.x * speed, y: 0, z: ctx.forward.z * speed })
        ctx.writeTag('BeltSpeed', speed)
      },
    })`,
    geometry: { kind: 'drawn', bounds: { length: 4, width: 0.6, top: 0.5 }, conveys: true },
  } as unknown as PartPackage
}

const PLC_PROGRAM = `
PROGRAM Main
VAR_INPUT
  BeltSpeed : LREAL;
END_VAR
VAR_OUTPUT
  DriveCmd : LREAL;
END_VAR
VAR
  acc : LREAL := 0.25;
END_VAR
  acc := acc + 0.01;
  DriveCmd := LN(5.7 + acc) + LOG(5.7 + acc) + EXP(0.2 + acc * 0.1)
    + SIN(acc) + COS(acc) + TAN(acc * 0.5)
    + ASIN(0.4) + ACOS(0.4) + ATAN(acc)
    + EXPT(2.0 + acc, 0.1) + BeltSpeed * 0.01;
END_PROGRAM
`

function buildScene(): SceneJSON {
  const part = (id: string, packageId: string, pos: [number, number, number], params: Record<string, unknown>): PartInstance =>
    ({ id, type: 'part', packageId, position: pos, rotationY: 0, params }) as unknown as PartInstance
  const parts: PartInstance[] = [
    part('belt', 'test.xplat.belt', [0, 1, 0], { segments: [[4, 0]], width: 0.6, height: 0.5 }),
  ]
  for (let i = 0; i < 4; i++) {
    parts.push(part(`b${i}`, 'test.xplat.box', [-1.5 + i * 0.62, 1.35, 0], {
      length: 0.6, height: 0.4, width: 0.4, mass: 10, color: '#e0a030',
    }))
  }
  return {
    version: SCENE_VERSION,
    packages: [boxPkg(), mathBeltPkg()],
    parts,
  }
}

describe('cross-platform exact determinism', () => {
  afterAll(() => clearPackages())

  it('produces identical bit patterns for libm transcendentals across platforms', () => {
    // Values chosen where platform libm / V8 / JSC are known to differ by 1 ULP.
    expect(f64Hex(portableMath.log(5.7))).toBe('0x3ffbd8f30f4bbf38')
    expect(f64Hex(portableMath.sin(1e300))).toBe('0xbfea2c16b010e385')
    expect(portableMath.pow(1, Number.NaN)).toBeNaN()
    expect(portableMath.pow(1, Number.POSITIVE_INFINITY)).toBeNaN()
    expect(portableMath.pow(-1, Number.NEGATIVE_INFINITY)).toBeNaN()
    expect(Object.is(portableMath.sin(-0), -0)).toBe(true)
    expect(portableMath.cos(-0)).toBe(1)

    const p = compile(`
      VAR_OUTPUT
        a, b, c, d, e, f, g, h, i, j : LREAL;
      END_VAR
      a := LN(5.7);
      b := LOG(5.7);
      c := EXP(1.7);
      d := SIN(1.234567);
      e := COS(1.234567);
      f := TAN(1.234567);
      g := ASIN(0.4);
      h := ACOS(0.4);
      i := ATAN(1.234567);
      j := EXPT(2.0, 0.1);
    `)
    p.scan(0.01)
    expect(f64Hex(p.get('a') as number)).toBe(f64Hex(portableMath.log(5.7)))
    expect(f64Hex(p.get('b') as number)).toBe(f64Hex(portableMath.log10(5.7)))
    expect(f64Hex(p.get('c') as number)).toBe(f64Hex(portableMath.exp(1.7)))
    expect(f64Hex(p.get('d') as number)).toBe(f64Hex(portableMath.sin(1.234567)))
    expect(f64Hex(p.get('e') as number)).toBe(f64Hex(portableMath.cos(1.234567)))
    expect(f64Hex(p.get('f') as number)).toBe(f64Hex(portableMath.tan(1.234567)))
    expect(f64Hex(p.get('g') as number)).toBe(f64Hex(portableMath.asin(0.4)))
    expect(f64Hex(p.get('h') as number)).toBe(f64Hex(portableMath.acos(0.4)))
    expect(f64Hex(p.get('i') as number)).toBe(f64Hex(portableMath.atan(1.234567)))
    expect(f64Hex(p.get('j') as number)).toBe(f64Hex(portableMath.pow(2.0, 0.1)))
  })

  it('reproduces exact world and PLC hashes for contacts, PLC math, and behavior.js', () => {
    clearPackages()
    const scene = buildScene()
    const run = () => {
      const world = new SimWorld(contacts, scene, { hz: 60 })
      const runs = [{ controller: '', source: PLC_PROGRAM, scanMs: 10 }]
      const plc = new PlcGroup(runs)
      const recorder = new RunRecorder(scene, world.hz)
      recorder.input(world, { type: 'runProgram', runs })
      const dt = 1 / world.hz
      try {
        for (let step = 0; step < 120; step++) {
          plc.beforeStep(world, dt)
          world.step()
          if (recorder.due(world.stepCount)) recorder.checkpoint(world, plc.stateHash())
        }
        const log = recorder.read(world)
        const plcHash = plc.stateHash()
        return { log, plcHash }
      } finally {
        world.dispose()
      }
    }

    const first = run()
    const second = run()
    // The third box tips onto the second. The contact search includes the lower box stopping on the floor.
    expect(first.log.finalWorld).toBe(-517946406)
    expect(first.plcHash).toBe(-778357107)
    expect(second.log.finalWorld).toBe(first.log.finalWorld)
    expect(second.plcHash).toBe(first.plcHash)
    expect(reproduce(contactFactory(contacts), first.log)).toEqual({
      mismatch: null,
      step: first.log.end,
      checked: first.log.checks.length,
    })
  })
})
