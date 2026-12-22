/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { partAdvice } from '../core/parts/partAdvice'
import { tagKindMismatches, undeclaredParamReads, unknownSensingNames } from '../core/parts/partAuthoringChecks'
import { catalogEntry, formatEntry } from '../core/parts/partCatalog'
import { partFingerprint, storedPackageHash } from '../core/parts/partOrigin'
import { manifestOfPackage, PACKAGE_FORMAT } from '../core/parts/partPackage'
import { parseParamArgs, withParamArgs } from '../core/parts/partParamArgs'
import { clearPackages, registerPackage } from '../core/parts/partRegistry'
import { newerSdkLevel, PART_SDK_LEVEL } from '../core/parts/partSdk'
import { validatePartPackage } from '../core/parts/partValidate'
import { simReadyBehavior, simReadyPart } from '../core/parts/simReadyRig'
import { createSdkPart } from '../core/scene/scene'
import { buildPackage, packageToWorkspaceFiles, type PackageManifest } from './buildPackage'
import { shippedBehavior } from './shippedParts.node'
import { validatePart } from './validatePart'

const deck: PackageManifest = { id: 'acme.deck', name: 'Deck', geometry: { kind: 'rig', links: [{ name: 'deck', shape: { kind: 'box', size: [6, 0.1, 1] }, offset: [0, -0.05, 0], conveys: true }], joints: [], bounds: { length: 6, width: 1, top: 0.05, bottom: -0.1 } } }

const GOOD = `definePart({
  params: { speed: { type: 'number', default: 0.6 } },
  step(ctx) { ctx.setSurfaceVelocity({ x: ctx.forward.x * ctx.params.speed, y: 0, z: 0 }) },
})`

const rig: PackageManifest = {
  id: 'acme.arm',
  name: 'Arm',
  geometry: {
    kind: 'rig',
    links: [{ name: 'arm', shape: { kind: 'box', size: [1, 1, 1] }, offset: [0, 0, 0] }],
    joints: [{ name: 'shoulder', link: 'arm', type: 'revolute', axis: [0, 1, 0], min: -1, max: 1 }],
  },
}

const kinds = (m: PackageManifest, src: string): string[] => validatePart(m, src).diagnostics.map((d) => d.kind)

describe('snap: declared in the manifest (package format 4)', () => {
  const flush = { flush: true } as const
  // l / w: the params a tile snap names
  const script = (snap?: string) => `definePart({ params: { l: { type: 'number', default: 1 }, w: { type: 'number', default: 1 } }, ${snap ? `snap: ${snap}, ` : ''}step(){} })`

  it("takes the manifest's snap", () => {
    const r = validatePart({ ...rig, snap: flush }, script())
    expect(r.ok).toBe(true)
    expect(r.package?.snap).toEqual(flush)
  })

  it('still reads a snap declared in definePart when the manifest has none (behavior code written before format 4), in the current spelling', () => {
    const r = validatePart(rig, script("{ edges: { group: 'g', lengthParam: 'l', widthParam: 'w' } }"))
    expect(r.package?.snap).toEqual({ tile: { group: 'g', lengthParam: 'l', widthParam: 'w' } })
  })

  it('accepts the same snap in both places (a stored part whose code predates the move) and refuses two different ones', () => {
    expect(validatePart({ ...rig, snap: flush }, script('{ flush: true }')).ok).toBe(true)
    const r = validatePart({ ...rig, snap: flush }, script("{ tile: { group: 'g', lengthParam: 'l', widthParam: 'w' } }"))
    expect(r.ok).toBe(false)
    expect(r.diagnostics.map((d) => d.message).join(' ')).toMatch(/belongs in the manifest/)
  })
})

describe('a beam or zone the script names but the rig lacks', () => {
  const eye: PackageManifest = {
    id: 'acme.eye',
    name: 'Eye',
    geometry: {
      kind: 'rig',
      links: [
        { name: 'lens', shape: { kind: 'frame' }, offset: [0, 0, 0], beam: { range: 1 } },
        { name: 'mouth', shape: { kind: 'frame' }, offset: [0, 0, 0], zone: { size: [1, 1, 1] } },
      ],
      joints: [],
    },
  }

  it('is refused at its line, with the near name', () => {
    const r = validatePart(eye, "definePart({\n  step(ctx) { ctx.sense('lense'); ctx.zone('mouth') },\n})")
    expect(r.diagnostics).toHaveLength(1)
    expect(r.diagnostics[0]).toMatchObject({ kind: 'rig', line: 2, column: 26 })
    expect(r.diagnostics[0]?.message).toBe(`ctx.sense('lense'): no rig link "lense" has a beam, so it always reads clear (did you mean "lens"?)`)
  })

  it('a zone is not a beam, and a computed name, a comment and a part that is not a rig are left alone', () => {
    expect(unknownSensingNames("ctx.sense('mouth')", eye.geometry).map((r) => r.what)).toEqual(['beam'])
    expect(unknownSensingNames("ctx.despawn('lens')", eye.geometry).map((r) => r.known)).toEqual([['mouth']])
    expect(unknownSensingNames("ctx.sense('e' + i)\n// ctx.sense('gone')\nctx.zoneAge('mouth', {})\nctx.sense(`e${i}`)", eye.geometry)).toEqual([])
    expect(unknownSensingNames("ctx.sense('gone')", { kind: 'function' } as unknown as PackageManifest['geometry'])).toEqual([])
  })

  it('finds a text call on a tag param that is not text, and a bit or number call on one that is', () => {
    const params = {
      labelTag: { type: 'tag', dir: 'out', stType: 'STRING', default: '' },
      codeTag: { type: 'tag', dir: 'out', stType: 'DINT', default: '' },
    } as const
    const source = [
      'ctx.writeText(ctx.params.labelTag, text)',
      'ctx.writeNumber(ctx.params.codeTag, 3)',
      'ctx.writeText(ctx.params.codeTag, text)',
      'const n = ctx.readNumber(ctx.params.labelTag)',
      '// ctx.readTag(ctx.params.labelTag)',
    ].join('\n')
    expect(tagKindMismatches(source, params).map((r) => [r.call, r.param, r.line])).toEqual([['writeText', 'codeTag', 3], ['readNumber', 'labelTag', 4]])
  })
})

describe('a param the script reads but the part does not declare', () => {
  const speed = { type: 'number', default: 1 } as const

  it('is refused at its line, with the near name when there is one', () => {
    const r = validatePart(deck, "definePart({\n  params: { speed: { type: 'number', default: 1 } },\n  step(ctx) { const v = ctx.params.sped },\n})")
    expect(r.ok).toBe(false)
    const d = r.diagnostics.find((x) => x.message.startsWith('ctx.params.sped'))
    expect(d).toMatchObject({ kind: 'package', line: 3, column: 36 })
    expect(d?.message).toMatch(/did you mean "speed"/)
  })

  it('lists the params when no name is close, and says so when there are none', () => {
    expect(undeclaredParamReads('ctx.params.height', { speed })).toEqual([{ name: 'height', line: 1, column: 12 }])
    const r = validatePart(deck, 'definePart({ step(ctx) { ctx.params.height } })')
    expect(r.diagnostics.map((d) => d.message)).toContain('ctx.params.height is not a param of this part, so it reads undefined (it declares none)')
  })

  it('sees ?. and a bracketed literal, and not a comment, a string or another object\'s params', () => {
    const src = [
      'ctx.params?.alpha',
      "ctx.params['beta']",
      '// ctx.params.gamma',
      "const s = 'ctx.params.delta'",
      'other.params.epsilon',
      'ctx.params[key]',
    ].join('\n')
    expect(undeclaredParamReads(src, {}).map((r) => r.name)).toEqual(['alpha', 'beta'])
  })

  it('a declared name inherited from Object.prototype is not a pass (toString is not a param)', () => {
    expect(undeclaredParamReads('ctx.params.toString', {}).map((r) => r.name)).toEqual(['toString'])
  })
})

describe('validatePart', () => {
  it('returns ok + the built package for a clean part', () => {
    const res = validatePart(deck, GOOD)
    expect(res.ok).toBe(true)
    expect(res.diagnostics).toEqual([])
    expect(res.package?.params).toHaveProperty('speed')
  })

  it('reports a determinism violation with kind + line, and never throws', () => {
    const res = validatePart(deck, `definePart({\n  step(ctx) { ctx.setSurfaceVelocity({ x: Math.random(), y: 0, z: 0 }) },\n})`)
    expect(res.ok).toBe(false)
    expect(res.package).toBeUndefined()
    const det = res.diagnostics.find((d) => d.kind === 'determinism')
    expect(det?.message).toMatch(/Math\.random/)
    expect(det?.line).toBe(2)
  })

  it('does not double-report a determinism failure as a load error', () => {
    const res = validatePart(deck, `definePart({ step(){ Date.now() } })`)
    expect(kinds(deck, `definePart({ step(){ Date.now() } })`)).toEqual(['determinism'])
    expect(res.diagnostics.every((d) => d.kind !== 'load')).toBe(true)
  })

  it('reports a load failure when the script never calls definePart', () => {
    const res = validatePart(deck, 'const x = 1')
    expect(res.ok).toBe(false)
    expect(res.diagnostics).toHaveLength(1)
    expect(res.diagnostics[0]).toMatchObject({ kind: 'load' })
    expect(res.diagnostics[0]!.message).toMatch(/definePart/)
  })

  it('bakes useParam when it names a boolean param on an interactive part, and reports it', () => {
    const res = validatePart(deck, `definePart({
      interactive: true,
      useParam: 'active',
      params: { active: { type: 'boolean', default: false } },
      step(ctx) { ctx.report('active', ctx.params.active !== ctx.used()) },
    })`)
    expect(res.ok).toBe(true)
    expect(res.package?.interactive).toBe(true)
    expect(res.package?.useParam).toBe('active')
  })

  // The param is only where the hand state starts: Use never writes it, so the state the device is actually in
  // (after hand presses, or under a program) exists only inside step(). The same contract as setpointFor.
  it('rejects a useParam with no matching ctx.report', () => {
    const res = validatePart(deck, `definePart({
      interactive: true,
      useParam: 'active',
      params: { active: { type: 'boolean', default: false } },
      step(ctx) { if (ctx.used()) {} },
    })`)
    expect(res.ok).toBe(false)
    expect(res.package).toBeUndefined()
    expect(res.diagnostics.some((d) => d.kind === 'package' && /useParam: names "active".*ctx\.report\('active'/.test(d.message))).toBe(true)
  })

  it('bakes useLinks naming rig links, each with a reported boolean hand state or true', () => {
    const twoDevices: PackageManifest = { ...deck, geometry: { ...deck.geometry, links: [...(deck.geometry as unknown as { links: [] }).links, { name: 'gate', shape: { kind: 'frame' }, offset: [0, 0, 0] }, { name: 'estop', shape: { kind: 'frame' }, offset: [0, 0, 0] }] } as PackageManifest['geometry'] }
    const res = validatePart(twoDevices, `definePart({
      interactive: true,
      useLinks: { gate: 'gateOpen', estop: true },
      params: { gateOpen: { type: 'boolean', default: false } },
      step(ctx) { ctx.report('gateOpen', ctx.params.gateOpen !== ctx.used('gate')) },
    })`)
    expect(res.ok).toBe(true)
    expect(res.package?.useLinks).toEqual({ gate: 'gateOpen', estop: true })
    const bad = validatePart(twoDevices, `definePart({
      interactive: true,
      useLinks: { door: true, gate: 'gateOpen', estop: 'speed' },
      params: { gateOpen: { type: 'boolean', default: false }, speed: { type: 'number', default: 1 } },
      step(ctx) {},
    })`)
    expect(bad.ok).toBe(false)
    const messages = bad.diagnostics.map((d) => d.message)
    expect(messages).toContain('useLinks: "door" is not a rig link, so no press reaches it')
    expect(messages.some((m) => /useLinks\.gate: names "gateOpen".*ctx\.report/.test(m))).toBe(true)
    expect(messages.some((m) => /useLinks\.estop: must name a boolean param or be true/.test(m))).toBe(true)
    const notInteractive = validatePart(twoDevices, `definePart({ useLinks: { estop: true }, step() {} })`)
    expect(notInteractive.diagnostics).toContainEqual({ kind: 'package', message: 'useLinks: requires interactive: true' })
  })

  // A hand state is reported when the first tick reports it, so a key built from the link name counts.
  it('takes a hand state reported under a computed key', () => {
    const doors: PackageManifest = { ...deck, geometry: { ...deck.geometry, links: [...(deck.geometry as unknown as { links: [] }).links, { name: 'HoodDoor', shape: { kind: 'frame' }, offset: [0, 0, 0] }] } as PackageManifest['geometry'] }
    const computed = validatePart(doors, `definePart({
      interactive: true,
      useLinks: { HoodDoor: 'door_HoodDoor' },
      params: { door_HoodDoor: { type: 'boolean', default: false } },
      step(ctx) { for (const link of ['HoodDoor']) ctx.report('door_' + link, ctx.params['door_' + link] !== ctx.used(link)) },
    })`)
    expect(computed.diagnostics).toEqual([])
    expect(computed.package?.useLinks).toEqual({ HoodDoor: 'door_HoodDoor' })
    // a key computed for some other name is still no report of the hand state
    const other = validatePart(doors, `definePart({
      interactive: true,
      useLinks: { HoodDoor: 'door_HoodDoor' },
      params: { door_HoodDoor: { type: 'boolean', default: false } },
      step(ctx) { for (const link of ['HoodDoor']) ctx.report('gate_' + link, true) },
    })`)
    expect(other.diagnostics.some((d) => /useLinks\.HoodDoor: names "door_HoodDoor".*ctx\.report/.test(d.message))).toBe(true)
  })

  it('takes an empty useLinks as no hand devices', () => {
    const res = validatePart(deck, `definePart({ useLinks: {}, step() {} })`)
    expect(res.diagnostics).toEqual([])
    expect(res.package?.useLinks).toBeUndefined()
  })

  it('rejects useParam without interactive: true', () => {
    const res = validatePart(deck, `definePart({
      useParam: 'active',
      params: { active: { type: 'boolean', default: false } },
      step() {},
    })`)
    expect(res.ok).toBe(false)
    expect(res.diagnostics).toContainEqual({ kind: 'package', message: 'useParam: requires interactive: true' })
  })

  it('rejects useParam that does not name a boolean param', () => {
    const res = validatePart(deck, `definePart({
      interactive: true,
      useParam: 'speed',
      params: { speed: { type: 'number', default: 1 } },
      step() {},
    })`)
    expect(res.ok).toBe(false)
    expect(res.diagnostics.some((d) => d.kind === 'package' && /useParam: must name a boolean param/.test(d.message))).toBe(true)
  })

  // setpointFor is the link the Inspector trusts blindly to swap the live commanded value into a field, so a
  // typo has to fail the build rather than leave a dead readout that silently keeps showing the authored value.
  it('bakes a setpointFor tag that names a number param and reports it', () => {
    const res = validatePart(deck, `definePart({
      params: {
        speed: { type: 'number', default: 1 },
        speedTag: { type: 'tag', dir: 'in', stType: 'REAL', setpointFor: 'speed', default: '' },
      },
      step(ctx) { ctx.report('speed', ctx.params.speed) },
    })`)
    expect(res.ok).toBe(true)
    expect(res.package?.params.speedTag).toMatchObject({ setpointFor: 'speed' })
  })

  // setpointFor promises the Inspector that a tag replaces a param; ctx.report is what makes the number
  // behind that promise the one step() actually computed. Declaring without reporting leaves the readout on
  // the host's re-derivation of the comms convention, which is exactly the drift this pair exists to prevent.
  it('rejects a setpointFor with no matching ctx.report', () => {
    const res = validatePart(deck, `definePart({
      params: {
        speed: { type: 'number', default: 1 },
        speedTag: { type: 'tag', dir: 'in', stType: 'REAL', setpointFor: 'speed', default: '' },
      },
      step(ctx) { ctx.report('other', 1) },
    })`)
    expect(res.ok).toBe(false)
    expect(res.diagnostics.some((d) => /must also call ctx\.report\('speed'/.test(d.message))).toBe(true)
  })

  // an undeclared tag param is invisible to the wiring check, so an authored one is refused, naming both fields
  it('rejects a tag param that declares no dir or stType', () => {
    const res = validatePart(deck, `definePart({ params: { runTag: { type: 'tag', default: '' } }, step(ctx) {} })`)
    expect(res.ok).toBe(false)
    expect(res.diagnostics.map((d) => d.message).filter((m) => /params\.runTag\.(dir|stType)/.test(m))).toHaveLength(2)
  })

  it('rejects a setpointFor naming a missing or non-number param', () => {
    const missing = validatePart(deck, `definePart({
      params: { speed: { type: 'number', default: 1 }, speedTag: { type: 'tag', dir: 'in', stType: 'REAL', setpointFor: 'sped', default: '' } },
      step(ctx) { ctx.report('sped', 1) },
    })`)
    expect(missing.ok).toBe(false)
    expect(missing.diagnostics.some((d) => /params\.speedTag\.setpointFor: must name a number param/.test(d.message))).toBe(true)

    const wrongKind = validatePart(deck, `definePart({
      params: { run: { type: 'boolean', default: false }, speedTag: { type: 'tag', dir: 'in', stType: 'REAL', setpointFor: 'run', default: '' } },
      step(ctx) { ctx.report('run', true) },
    })`)
    expect(wrongKind.ok).toBe(false)
    expect(wrongKind.diagnostics.some((d) => /params\.speedTag\.setpointFor: must name a number param/.test(d.message))).toBe(true)
  })

  it('rejects setpointFor on a param that is not a tag', () => {
    const res = validatePart(deck, `definePart({
      params: { speed: { type: 'number', default: 1 }, note: { type: 'string', setpointFor: 'speed', default: '' } },
      step() {},
    })`)
    expect(res.ok).toBe(false)
    expect(res.diagnostics).toContainEqual({
      kind: 'package',
      message: 'params.note.setpointFor: setpointFor is only valid on a tag param',
    })
  })

  it('reports a declared joint that is not in the rig geometry', () => {
    const res = validatePart(rig, 'definePart({ joints: ["sholder"], step(){} })') // typo
    expect(res.ok).toBe(false)
    expect(res.diagnostics).toEqual([{ kind: 'rig', message: 'declared joint "sholder" is not a rig joint' }])
  })

  it('accepts correct rig declarations (gripper = a link name)', () => {
    expect(validatePart(rig, 'definePart({ joints: ["shoulder"], grippers: ["arm"], step(){} })').ok).toBe(true)
  })

  it('reports a declared lamp that is no link\'s `lamps` entry and no drawn submesh\'s `lamps` entry', () => {
    expect(validatePart(rig, 'definePart({ lamps: ["beacon"], step(){} })').diagnostics).toEqual([
      { kind: 'rig', message: 'declared lamp "beacon" is not a rig lamp (an entry of a link\'s `lamps`, named or taking the link\'s name, or of a drawn submesh\'s `lamps`)' },
    ])
    // 'arm' is a real link but has no emissive colour → still rejected
    expect(validatePart(rig, 'definePart({ lamps: ["arm"], step(){} })').ok).toBe(false)
  })

  it('accepts a lamp named by a mesh link\'s `lamps` entry (a panel with several lens materials)', () => {
    // The multi-lamp form names each lamp itself, not its link: the Diverter's two lenses are primitives of
    // one mesh, so they can't each be a link. The typo guard has to know both forms or it rejects the good one.
    const panel: PackageManifest = {
      id: 'oip.panel',
      name: 'Panel',
      geometry: {
        kind: 'rig',
        links: [{
          name: 'housing',
          shape: { kind: 'mesh', asset: 'glb', materials: { LensA: 'lensA', LensB: 'lensB' } },
          lamps: [{ material: 'LensA', name: 'red', emissive: [1, 0, 0] }, { material: 'LensB', name: 'green', emissive: [0, 1, 0] }],
          offset: [0, 0, 0],
        }],
        joints: [],
      },
      assets: [{ id: 'glb', mime: 'model/gltf-binary', data: 'AAAA' }],
      materials: [{ id: 'lensA', color: [0.2, 0, 0] }, { id: 'lensB', color: [0, 0.2, 0] }],
    }
    expect(validatePart(panel, 'definePart({ lamps: ["red", "green"], step(ctx){ ctx.lamps.red = true } })').diagnostics).toEqual([])
    // and a typo in one of them is still caught
    expect(validatePart(panel, 'definePart({ lamps: ["red", "grene"], step(){} })').ok).toBe(false)
  })

  it('bakes interactive into the package when the behavior declares it (C-interaction)', () => {
    expect(validatePart(deck, 'definePart({ interactive: true, step(){} })').package?.interactive).toBe(true)
    expect(validatePart(deck, GOOD).package?.interactive).toBeUndefined() // not set when not declared
  })

  it('accepts a declared lamp on a link that carries a lamp', () => {
    const lit: PackageManifest = {
      id: 'acme.lit',
      name: 'Lit',
      geometry: { kind: 'rig', links: [{ name: 'red', shape: { kind: 'cylinder', radius: 0.1, height: 0.1 }, offset: [0, 0, 0], lamps: [{ emissive: [1, 0, 0] }] }], joints: [] },
    }
    expect(validatePart(lit, 'definePart({ lamps: ["red"], step(){} })').ok).toBe(true)
  })

  // geometry() output, checked at default params: only the script's result can show these
  const drawing = (part: string): string => `definePart({ geometry(g) { return [${part}] }, step() {} })`
  const fn: PackageManifest = { id: 'acme.fn', name: 'Fn', geometry: { kind: 'drawn', bounds: { length: 1, width: 1, top: 1 } }, materials: [{ id: 'paint', color: [1, 0, 0] }] }
  it('reports a geometry() submesh naming a material the manifest does not declare', () => {
    const r = validatePart(fn, drawing("{ desc: g.box([1, 1, 1], [0, 0, 0]), material: 'band' }"))
    expect(r.ok).toBe(false)
    expect(r.diagnostics[0]!.message).toMatch(/names material "band"/)
    expect(validatePart(fn, drawing("{ desc: g.box([1, 1, 1], [0, 0, 0]), material: 'paint' }")).ok).toBe(true)
  })
  it("groups a robot tool's undeclared materials into one diagnostic", () => {
    const r = validatePart(fn, drawing("{ desc: g.box([1, 1, 1], [0, 0, 0]), material: 'eoatPaint' }, { desc: g.box([1, 1, 1], [0, 0, 0]), material: 'eoatCup' }"))
    expect(r.ok).toBe(false)
    const about = r.diagnostics.filter((d) => /eoat/.test(d.message))
    expect(about).toHaveLength(1)
    expect(about[0]!.message).toContain('eoatCup')
  })

  it('reports a spinning instanced bank whose axis is not local Z (the only axis a bank turns about)', () => {
    const bank = (axis: string): string => drawing(`{ desc: g.box([1, 1, 1], [0, 0, 0]), finish: 'roller', instances: [{ position: [0, 0, 0] }], spin: { axis: ${axis}, radius: 0.02, speed: 'rpm' } }`)
    expect(validatePart(fn, bank('[1, 0, 0]')).diagnostics[0]!.message).toMatch(/spin\.axis must be \[0, 0, 1\] or \[0, 0, -1\]/)
    expect(validatePart(fn, bank('[0, 0, -1]')).ok).toBe(true)
    expect(validatePart(fn, bank('[0, 0, 2]')).ok).toBe(true) // any length along Z
    // a plain (non-instanced) submesh turns about any axis
    expect(validatePart(fn, drawing("{ desc: g.box([1, 1, 1], [0, 0, 0]), spin: { axis: [1, 0, 0], radius: 0.02, speed: 'rpm' } }")).ok).toBe(true)
  })

  it('collects all problems at once (determinism + rig) instead of stopping at the first', () => {
    // determinism stops the load, so rig decls can't be read in the same pass - but multiple determinism
    // violations are all reported together
    const res = validatePart(deck, `definePart({ step(){ Date.now(); fetch('/x') } })`)
    expect(res.diagnostics.map((d) => d.message).join(' ')).toMatch(/Date/)
    expect(res.diagnostics.map((d) => d.message).join(' ')).toMatch(/fetch/)
  })
})

describe('where a project copy came from (package format 6: origin)', () => {
  it('a part folder written before format 6 (basedOn / fromShelf, no format number) still builds with its record', () => {
    const old = { ...deck, basedOn: 'a1', fromShelf: 's1' } as unknown as PackageManifest
    const r = validatePart(old, GOOD)
    expect(r.package?.origin).toEqual({ app: 'a1', shelf: 's1' })
    expect(r.package).not.toHaveProperty('basedOn')
  })
})

describe('the Part SDK level stamp (core/parts/partSdk.ts)', () => {
  it("stamps a new part with this build's level and its fingerprint", () => {
    const pkg = validatePart(deck, GOOD).package!
    expect(pkg.sdk).toEqual({ level: PART_SDK_LEVEL, of: partFingerprint(pkg) })
  })

  it('keeps a stamp from a newer build while the part is unchanged, so loading it keeps its level', () => {
    const made = validatePart(deck, GOOD).package!
    const fromNewer = { ...made, sdk: { level: PART_SDK_LEVEL + 3, of: made.sdk!.of } }
    const reloaded = validatePart(manifestOfPackage(fromNewer), fromNewer.behavior).package!
    expect(reloaded.sdk?.level).toBe(PART_SDK_LEVEL + 3)
    expect(newerSdkLevel(reloaded)).toBe(PART_SDK_LEVEL + 3)
  })

  it("takes this build's level once the part has changed since its stamp", () => {
    const made = validatePart(deck, GOOD).package!
    const manifest = { ...manifestOfPackage(made), sdk: { level: PART_SDK_LEVEL + 3, of: made.sdk!.of }, name: 'Renamed deck' }
    const edited = validatePart(manifest, made.behavior).package!
    expect(edited.sdk?.level).toBe(PART_SDK_LEVEL)
    expect(newerSdkLevel(edited)).toBeUndefined()
  })

  it('leaves the fingerprint alone, so stamping never reads as an update or an edit', () => {
    const made = validatePart(deck, GOOD).package!
    const { sdk: _sdk, ...unstamped } = made
    expect(partFingerprint(unstamped)).toBe(partFingerprint(made))
    expect(storedPackageHash(unstamped)).toBe(storedPackageHash(made))
  })
})

describe('geometry(): a spinning instanced bank', () => {
  const bank = (look: string): string =>
    `definePart({ params: { speed: { type: 'number', default: 1 } }, geometry(g) { return [{ desc: g.box([1, 1, 1], [0, 0, 0]), ${look}, instances: [{ position: [0, 0, 0] }, { position: [1, 0, 0] }], spin: { axis: [0, 0, 1], radius: 0.1, speed: 'speed' } }] }, step() {} })`
  const messages = (m: PackageManifest, src: string): string[] => validatePart(m, src).diagnostics.map((d) => d.message)

  it('says a bank whose material has no grain to turn holds still, and how to turn its teeth instead', () => {
    expect(messages(rig, bank("finish: 'bolt'"))).toEqual([expect.stringContaining('finish "bolt" has no grain to turn, so it holds still')])
    const plain = { ...rig, materials: [{ id: 'steel', color: [0.5, 0.5, 0.5] as [number, number, number] }] }
    expect(messages(plain, bank("material: 'steel'"))).toEqual([expect.stringContaining('draw each one as its own submesh, which turns its mesh')])
  })

  it("is quiet for a roller finish or an object-space triplanar material, whose grain turns", () => {
    expect(messages(rig, bank("finish: 'roller'"))).toEqual([])
    const grained = { ...rig, assets: [{ id: 'tex', mime: 'image/webp', url: '/textures/x.webp' }], materials: [{ id: 'arm', albedo: 'tex', triplanar: { space: 'object' as const, scale: 2 } }] }
    expect(messages(grained, bank("material: 'arm'"))).toEqual([])
  })
})

// A swept deck (conveyor.bed 'sweep') is declared in two places a validator keeps its own table of: the bed kind
// (core/parts/partValidate CONVEYOR_BED_RULE) and the param type its handle drags (core/parts/partAuthoringChecks
// HANDLE_PARAM_TYPE). Both shipped without the bed in them, so the engine carried cargo up a helix while every
// manifest that asked for one was refused here. Only a part going through this door catches that: an e2e gate
// that builds its package in the page runs neither table.
describe('a swept deck is declarable (docs/part-authoring-guide.md "A deck that turns and climbs")', () => {
  const spiral: PackageManifest = {
    id: 'acme.spiral',
    name: 'Spiral',
    conveyor: { bed: 'sweep', surface: 'belt', speedParam: 'speed' },
    geometry: { kind: 'drawn', conveys: true, bounds: { length: 2.3, width: 2.3, top: 3 } },
  }
  const body = (handle: string): string => `definePart({
  params: {
    rows: { type: 'numberList', arity: 4, default: [[1080, 0.8, 3, 0]]${handle} },
    width: { type: 'number', default: 0.7 },
    speed: { type: 'number', default: 0.6 },
  },
  geometry(g, p) {
    return [{ desc: g.sweep([[-0.1, -0.35], [-0.1, 0.35], [0, 0.35], [0, -0.35]], g.sweptPath(p.rows), { caps: true }), finish: 'belt' }]
  },
  step(ctx) { ctx.setSurfaceSpeed(ctx.params.speed) },
})`
  const SWEEP_HANDLE = `, handle: { kind: 'sweep', widthParam: 'width' }`

  it('a three-turn spiral passes every check an author meets', () => {
    const res = validatePart(spiral, body(SWEEP_HANDLE))
    expect(res.diagnostics).toEqual([])
    expect(res.ok).toBe(true)
    expect(res.package?.conveyor?.bed).toBe('sweep')
  })

  it('and the bed still refuses a rows param with no `sweep` handle on it', () => {
    const res = validatePart(spiral, body(''))
    expect(res.ok).toBe(false)
    expect(res.diagnostics.map((d) => d.message).join('\n')).toMatch(/'sweep' bed is shaped by a `sweep` handle/)
  })

  it('a guarded spiral passes too, with its two toggles named on the handle', () => {
    // the host builds the rail colliders along the centreline from these (core/guards/sweptGuards.ts); the
    // geometry below draws the rail itself. Proven through validatePart, the door check-part and add-part use:
    // the swept bed shipped unreachable because only an in-page gate ever built it.
    const guarded = body(`, handle: { kind: 'sweep', widthParam: 'width', leftGuardParam: 'leftGuard', rightGuardParam: 'rightGuard' }`)
      .replace(`speed: { type: 'number', default: 0.6 },`, `speed: { type: 'number', default: 0.6 },
    leftGuard: { type: 'boolean', default: true },
    rightGuard: { type: 'boolean', default: true },`)
    const res = validatePart(spiral, guarded)
    expect(res.diagnostics).toEqual([])
    expect(res.ok).toBe(true)
  })

  it('and refuses a guard toggle that names a param of the wrong type', () => {
    const wrong = body(`, handle: { kind: 'sweep', widthParam: 'width', leftGuardParam: 'width' }`)
    expect(validatePart(spiral, wrong).diagnostics.map((d) => d.message).join('\n')).toMatch(/leftGuardParam/)
  })

  it('and the handle still refuses a param that is not the rows table', () => {
    const onNumber = body(SWEEP_HANDLE).replace(
      `speed: { type: 'number', default: 0.6 }`,
      `speed: { type: 'number', default: 0.6, handle: { kind: 'sweep' } }`,
    )
    expect(validatePart(spiral, onNumber).diagnostics.map((d) => d.message).join('\n'))
      .toMatch(/a 'sweep' handle drags a 'numberList' param, not a 'number' one/)
  })
})

describe('mesh link tileUv validation (validatePartPackage)', () => {
  const withTileUv = (tileUv: unknown) => ({
    format: PACKAGE_FORMAT,
    id: 'acme.beam',
    name: 'Beam',
    behavior: 'definePart({ params: { span: { type: "number", default: 2 } }, step() {} })',
    params: { span: { type: 'number', default: 2 } },
    assets: [{ id: 'glb', mime: 'model/gltf-binary', data: 'AAAA' }],
    geometry: {
      kind: 'rig',
      links: [{
        name: 'beam',
        offset: [0, 0, 0],
        shape: { kind: 'mesh', asset: 'glb', sizeParams: [{ axis: 0, param: 'span' }], tileUv },
      }],
      joints: [],
    },
  })

  it('accepts tileUv on a stretched axis and rejects mismatched axis, invalid uv, empty materials and empty tileUv', () => {
    expect(validatePartPackage(withTileUv([{ axis: 0, uv: 'u', materials: ['Steel'] }]))).toEqual([])
    const badAxis = validatePartPackage(withTileUv([{ axis: 1, uv: 'u', materials: ['Steel'] }]))
    expect(badAxis.some((p) => p.field.endsWith('tileUv[0].axis'))).toBe(true)
    const badUv = validatePartPackage(withTileUv([{ axis: 0, uv: 'w', materials: ['Steel'] }]))
    expect(badUv.some((p) => p.field.endsWith('tileUv[0].uv'))).toBe(true)
    const emptyMaterials = validatePartPackage(withTileUv([{ axis: 0, uv: 'u', materials: [] }]))
    expect(emptyMaterials.some((p) => p.field.endsWith('tileUv[0].materials'))).toBe(true)
    const emptyTileUv = validatePartPackage(withTileUv([]))
    expect(emptyTileUv.some((p) => p.field.endsWith('tileUv'))).toBe(true)
  })
})

// check-part takes the way cargo runs on a deck from the part's ports and its straight bed, not from the deck's
// shape. A right-angle transfer declares one side port, and its straight run is the bed: a guide along the far side
// of the rollers is a wall for both.
describe('the way cargo runs on a deck, for the lane check', () => {
  const BEHAVIOR = `definePart({
  params: {
    length: { type: 'number', default: 0.7, min: 0.7, max: 0.7, hidden: true, handle: { kind: 'face', axis: 'x' } },
    width: { type: 'number', default: 0.4, min: 0.4, max: 0.4, hidden: true, handle: { kind: 'face', axis: 'z' } },
    speed: { type: 'number', default: 0.5 },
  },
  step() {},
})`

  const transfer = (guide: { size: [number, number, number]; offset: [number, number, number] }, bed: boolean): PackageManifest =>
    ({
      id: 'test.transfer',
      name: 'Transfer',
      ...(bed ? { conveyor: { bed: 'straight', surface: 'roller', speedParam: 'speed' } } : {}),
      ports: [{ name: 'side', at: [0, 0, -0.2], out: [0, -1], flow: 'out', width: 0.4 }],
      geometry: {
        kind: 'rig',
        bounds: { length: 0.7, width: 0.4, top: 0.1, bottom: -0.8 },
        links: [
          { name: 'rollers', offset: [0, -0.02, 0], shape: { kind: 'box', size: [0.7, 0.04, 0.4] }, conveys: true },
          { name: 'guide', offset: guide.offset, shape: { kind: 'box', size: guide.size } },
        ],
        joints: [],
      },
    }) as unknown as PackageManifest

  const laneWarnings = (m: PackageManifest): string[] => {
    const r = validatePart(m, BEHAVIOR)
    expect(r.diagnostics).toEqual([])
    return partAdvice(r.package!).warnings.filter((w) => w.includes('inside the lane'))
  }

  it('takes a straight bed as a run along X beside the ports', () => {
    // a guide along the far side, coming in 6 cm from the +Z edge
    const farGuide = { size: [0.668, 0.08, 0.14] as [number, number, number], offset: [0, 0.025, 0.21] as [number, number, number] }
    expect(laneWarnings(transfer(farGuide, true))).toEqual([])
    // with the side port alone the rollers run only along Z, and the guide spans both their ends
    expect(laneWarnings(transfer(farGuide, false))).toHaveLength(1)
  })
})

describe('packageToWorkspaceFiles', () => {
  // A part that exercises every manifest field the serializer carries: a rig with a url-referenced asset +
  // a material (the bundled-example shape, e.g. oip.six-axis-robot) plus a behavior with exported params.
  const BEHAVIOR = `definePart({
  params: { speed: { type: 'number', default: 0.6 }, label: { type: 'string', default: 'hi' } },
  step(ctx) { ctx.setJoint('shoulder', ctx.params.speed) },
})`

  const manifest: PackageManifest = {
    id: 'acme.arm',
    name: 'Acme Arm',
    category: 'Equipment',
    geometry: {
      kind: 'rig',
      links: [{ name: 'arm', shape: { kind: 'mesh', asset: 'armMesh', material: 'steel' }, offset: [0, 0, 0] }],
      joints: [{ name: 'shoulder', link: 'arm', type: 'revolute', axis: [0, 1, 0], min: -1, max: 1 }],
    },
    assets: [{ id: 'armMesh', mime: 'model/gltf-binary', url: '/models/arm.glb' }],
    materials: [{ id: 'steel', metalness: 1, roughness: 0.4 }],
  }

  it('round-trips a package back through the workspace-folder format', () => {
    const original = buildPackage(manifest, BEHAVIOR)
    const { manifestJson, behaviorJs } = packageToWorkspaceFiles(original)

    // behavior.js is the verbatim source
    expect(behaviorJs).toBe(original.behavior)

    // re-building from the written files yields an equivalent package (params re-baked from the behavior)
    const rebuilt = buildPackage(JSON.parse(manifestJson) as PackageManifest, behaviorJs)
    expect(rebuilt.geometry).toEqual(original.geometry)
    expect(rebuilt.assets).toEqual(original.assets)
    expect(rebuilt.materials).toEqual(original.materials)
    expect(rebuilt.category).toBe(original.category)
    expect(rebuilt.behavior).toBe(original.behavior)
    expect(rebuilt.params).toEqual(original.params)
  })

  it('persists an author-mode geometry edit (offset + box size) through save → reload', () => {
    // M1 part-authoring round-trip: edit a rig link's geometry the way controller.editRigLink does (a working
    // copy with the link replaced), serialize via Save, and re-import - the edit must survive verbatim.
    const boxManifest: PackageManifest = {
      id: 'acme.box',
      name: 'Box',
      geometry: { kind: 'rig', links: [{ name: 'body', shape: { kind: 'box', size: [1, 1, 1] }, offset: [0, 0, 0] }], joints: [] },
    }
    const pkg = buildPackage(boxManifest, `definePart({ step() {} })`)
    const g = pkg.geometry
    if (g.kind !== 'rig') throw new Error('expected rig')
    // mirror controller.editRigLink: offset nudged + box resized
    const editedGeom = {
      ...g,
      links: g.links.map((l) =>
        l.name === 'body' ? { ...l, offset: [0, 0.5, 0] as [number, number, number], shape: { kind: 'box' as const, size: [2, 0.25, 1] as [number, number, number] } } : l,
      ),
    }
    const edited = { ...pkg, geometry: editedGeom }

    const { manifestJson, behaviorJs } = packageToWorkspaceFiles(edited)
    const reloaded = buildPackage(JSON.parse(manifestJson) as PackageManifest, behaviorJs)
    expect(reloaded.geometry).toEqual(editedGeom)
  })

  it('omits absent optional fields rather than writing undefined/null', () => {
    const minimal = buildPackage({ id: 'acme.deck', name: 'Deck', geometry: { kind: 'rig', links: [{ name: 'deck', shape: { kind: 'box', size: [6, 0.1, 1] }, offset: [0, -0.05, 0], conveys: true }], joints: [], bounds: { length: 6, width: 1, top: 0.05, bottom: -0.1 } } }, `definePart({ step(ctx) { ctx.setSurfaceVelocity({ x: ctx.forward.x, y: 0, z: 0 }) } })`)
    const parsed = JSON.parse(packageToWorkspaceFiles(minimal).manifestJson) as Record<string, unknown>
    expect('category' in parsed).toBe(false)
    expect('assets' in parsed).toBe(false)
    expect('materials' in parsed).toBe(false)
    expect('thumbnail' in parsed).toBe(false)
  })
})

// A manifest's `description` says what the part is and `attribution` credits a model's author. Both ride the
// package, and the catalog prints them, so a credit a licence asks for has one place to live.
describe('a part description and attribution', () => {
  const manifest = (extra: Partial<PackageManifest> = {}): PackageManifest => ({
    id: 'acme.stand',
    name: 'Stand',
    geometry: { kind: 'rig', links: [{ name: 'post', shape: { kind: 'box', size: [0.1, 1, 0.1] }, offset: [0, 0.5, 0] }], joints: [], bounds: { length: 0.1, width: 0.1, top: 1 } },
    ...extra,
  })
  const BEHAVIOR = 'definePart({ params: {}, step(){} })'

  it('ride the package into the catalog', () => {
    const pkg = buildPackage(manifest({ description: 'A post that holds a sensor.', attribution: 'Model by Acme, CC BY 4.0' }), BEHAVIOR)
    expect(pkg.description).toBe('A post that holds a sensor.')
    expect(pkg.attribution).toBe('Model by Acme, CC BY 4.0')
    const entry = catalogEntry(pkg)
    expect(formatEntry(entry, false).join('\n')).toContain('A post that holds a sensor.')
    expect(formatEntry(entry, false).join('\n')).not.toContain('credit:')
    expect(formatEntry(entry, true).join('\n')).toContain('credit: Model by Acme, CC BY 4.0')
  })

  it('must be text of a bounded length', () => {
    const pkg = buildPackage(manifest(), BEHAVIOR)
    const fields = (p: unknown) => validatePartPackage(p).map((x) => x.field)
    expect(fields({ ...pkg, description: '  ' })).toEqual(['description'])
    expect(fields({ ...pkg, attribution: 7 })).toEqual(['attribution'])
    expect(fields({ ...pkg, description: 'x'.repeat(601) })).toEqual(['description'])
    expect(fields({ ...pkg, attribution: 'y'.repeat(300) })).toEqual([])
  })
})

// A freshly imported sim-ready model must load as it is: the behavior the import writes declares every param the
// model's manifest names, so check-part passes before anyone edits the script.
describe('a sim-ready import', () => {
  /** a frame mesh, the origin mid-deck on the deck top, and a hidden deck; `conveyor` is the scene's declaration */
  function model(conveyor: Record<string, unknown>) {
    const boxes: [number[], number[]][] = [
      [[-0.6, 0, -0.3], [0.6, 1.2, 0.3]],
      [[-0.5, -0.01, -0.2], [0.5, 0.01, 0.2]],
    ]
    return {
      asset: { version: '2.0' },
      scene: 0,
      scenes: [{ nodes: [0], extras: { oip: { v: 1, id: 'acme.belt', name: 'Belt', origin: 'Origin', conveyor } } }],
      nodes: [
        { name: 'Machine', mesh: 0, children: [1, 2] },
        { name: 'Origin', translation: [0, 0.8, 0] },
        { name: 'COL_Deck', mesh: 1, translation: [0, 0.79, 0], extras: { oip: { hidden: true, conveys: true } } },
      ],
      meshes: boxes.map((_, i) => ({ primitives: [{ attributes: { POSITION: i } }] })),
      accessors: boxes.map(([min, max]) => ({ type: 'VEC3', componentType: 5126, count: 8, min, max })),
    }
  }

  /** the part folder import-model writes, checked as check-part checks it */
  function imported(conveyor: Record<string, unknown>) {
    const r = simReadyPart(model(conveyor))
    if (!r.ok) throw new Error(r.problems.join('\n'))
    const behavior = simReadyBehavior(r.part, 'Belt')
    const manifest = {
      format: 7,
      id: 'acme.belt',
      name: 'Belt',
      category: 'Equipment',
      geometry: r.part.geometry,
      conveyor: r.part.header.conveyor,
      assets: [{ id: 'model', mime: 'model/gltf-binary', data: 'Z2xURg==' }],
    } as unknown as PackageManifest
    return validatePart(manifest, behavior)
  }

  it('declares the params its conveyor names, so the part loads as written', () => {
    const result = imported({ bed: 'straight', surface: 'roller', speedParam: 'beltSpeed', frictionParam: 'grip' })
    expect(result.ok, result.diagnostics.map((d) => d.message).join('\n')).toBe(true)
    const params = result.package!.params as Record<string, { type: string; default: unknown }>
    expect(params.beltSpeed).toMatchObject({ type: 'number', default: 0 })
    expect(params.grip).toMatchObject({ type: 'number', default: 0.42 })
    expect(params.length).toMatchObject({ type: 'number', default: 1 })
  })

  it('refuses a conveyor param a script cannot declare', () => {
    expect(() => imported({ bed: 'straight', surface: 'belt', speedParam: 'belt speed' })).toThrow(/conveyor\.speedParam: "belt speed" is not a param name/)
  })

  it('declares nothing more for a conveyor that names no param', () => {
    const result = imported({ bed: 'straight', surface: 'belt' })
    expect(result.ok).toBe(true)
    expect(Object.keys(result.package!.params).sort()).toEqual(['length', 'width'])
  })
})

// A product's settings given on a command line (core/parts/partParamArgs.ts withProductSettings), against the
// shipped spawner and pallet: `productSettings.<param>=value` needs no quoting in any shell, each value is checked
// against the product's own param, and the part stores the JSON text it reads.
describe('product settings as --params', () => {
  const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
  const example = (dir: string) => {
    const manifest = JSON.parse(readFileSync(join(repo, 'examples', 'parts', dir, 'rig.json'), 'utf8')) as PackageManifest
    return buildPackage(manifest, shippedBehavior(dir))
  }

  const spawner = example('box-spawner')
  beforeAll(() => {
    for (const pkg of [spawner, example('pallet'), example('box')]) registerPackage(pkg)
  })
  afterAll(() => clearPackages())
  const fresh = () => createSdkPart(spawner, 'sp', [0, 0, 0], 0, { placed: true })
  const apply = (part: ReturnType<typeof fresh>, text: string) => withParamArgs(part, parseParamArgs(text))

  it('takes the settings one at a time, checked against the product, and stores them as the JSON the part reads', () => {
    const part = apply(fresh(), 'product=oip.pallet,productSettings.size=1200x800,productSettings.mass=100')
    expect(part.params.product).toBe('oip.pallet')
    expect(JSON.parse(part.params.productSettings as string)).toEqual({ size: '1200x800', mass: 100 })
  })

  it('lays a later setting over the ones the part has, and starts again when the product changes', () => {
    const part = apply(apply(fresh(), 'product=oip.pallet,productSettings.size=1200x800'), 'productSettings.mass=50')
    expect(JSON.parse(part.params.productSettings as string)).toEqual({ size: '1200x800', mass: 50 })
    const whole = apply(part, 'productSettings={"mass":20}')
    expect(JSON.parse(whole.params.productSettings as string)).toEqual({ mass: 20 })
    expect(apply(part, 'productSettings=""').params.productSettings).toBe('')
  })

  it('refuses a name the product lacks, a value out of its range, and text that is not an object', () => {
    const part = apply(fresh(), 'product=oip.pallet')
    expect(() => apply(part, 'productSettings.mas=50')).toThrow(/oip\.pallet has no param "mas" \(it has .*mass/)
    expect(() => apply(part, 'productSettings.mass=5000')).toThrow(/productSettings\.mass=5000 does not fit/)
    expect(() => apply(part, 'productSettings={size:1200x800}')).toThrow(/one at a time instead: productSettings\.<param>=value/)
  })

  it('refuses a setting the spawner takes from its own param for this product, which would be stored and never read', () => {
    // a Box is sized by the spawner's own Box length / width / height / mass, not by its settings
    expect(() => apply(fresh(), 'productSettings.length=0.162')).toThrow(/productSettings\.length: while product="oip\.box", oip\.box-spawner sets it with its own param: give length=<value> instead/)
    expect(() => apply(fresh(), 'productSettings={"mass":1}')).toThrow(/give mass=<value> instead/)
    // the same names are the product's own settings once it is another product
    expect(JSON.parse(apply(fresh(), 'product=oip.pallet,productSettings.mass=20').params.productSettings as string)).toEqual({ mass: 20 })
  })
})
