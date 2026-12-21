import { readFileSync } from 'node:fs'
import type { PartDefinition } from '../../src/core/parts/partApi'
import { buildPackage, type PackageManifest } from '../../src/sim/buildPackage'

const length = 2.4, width = 0.6
const part: PartDefinition = {
  params: {
    enable: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Enable' },
    release: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Release' },
    occupied: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Occupied' },
    permit: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'DrivePermit' },
    running: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Running' },
    travel: { type: 'tag', dir: 'out', stType: 'REAL', default: 'Travel' },
    pulse: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Pulse' },
    length: { type: 'number', default: length, min: 1, unit: 'm', handle: { kind: 'face', axis: 'x' } },
    width: { type: 'number', default: width, min: 0.2, unit: 'm', handle: { kind: 'face', axis: 'z' } },
    speed: { type: 'number', default: 0.5, unit: 'm/s' },
    ramp: { type: 'number', default: 0.1, min: 0, unit: 's' },
    pitch: { type: 'number', default: 0.1, min: 0.001, unit: 'm' },
    range: { type: 'number', default: 0.7, min: 0, unit: 'm' },
    showBeam: { type: 'boolean', default: true },
  },
  lamps: ['led'],
  components: [
    { kind: 'presence', tagParam: 'occupied', rangeParam: 'range', beam: 'eye', lamp: 'led' },
    { kind: 'surfaceDrive', speedParam: 'speed', accelTimeParam: 'ramp', decelTimeParam: 'ramp',
      runFrom: 'permit', runningTagParam: 'running' },
    { kind: 'encoder', pitchParam: 'pitch', distanceTagParam: 'travel', pulseTagParam: 'pulse' },
    { kind: 'logic', name: 'AccumulationConveyor', outputs: {
      permit: ['and', ['or', ['not', ['driven', 'enable']], ['input', 'enable']],
        ['or', ['input', 'release'], ['not', ['previous', 'occupied']]]],
    } },
  ],
}

// Only the two hand-authored links, bounds and package metadata come from the common manifest.
export function sdkConveyor() {
  const path = 'examples/oip-script/accumulation-conveyor/manifest.json'
  const manifest: PackageManifest = JSON.parse(readFileSync(path, 'utf8'))
  if (manifest.geometry.kind !== 'rig') throw Error('Expected a conveyor rig')
  manifest.geometry.links.push(
    { name: 'belt', offset: [0, -0.025, 0], conveys: true, color: [0.045, 0.16, 0.17],
      shape: { kind: 'box', size: [length, 0.05, width], sizeParams: [
        { axis: 0, param: 'length', scale: 1, add: 0 }, { axis: 2, param: 'width', scale: 1, add: 0 },
      ] } },
    { name: 'rail', offset: [0, -0.075, 0], collision: 'none', color: [0.43, 0.49, 0.53], metalness: 0.65,
      shape: { kind: 'box', size: [length, 0.12, 0.035], sizeParams: [{ axis: 0, param: 'length', scale: 1, add: 0 }] },
      array: { copies: 2, centered: true, step: [0, 0, width + 0.035],
        stepParams: [{ axis: 2, param: 'width', scale: 1, add: 0.035 }] } },
    { name: 'roller', offset: [0, -0.07, 0], rotation: [1.57079633, 0, 0],
      collision: 'none', color: [0.41, 0.47, 0.49], metalness: 0.7,
      shape: { kind: 'cylinder', radius: 0.042, height: width, sizeParams: [{ axis: 1, param: 'width', scale: 1, add: 0 }] },
      array: { copies: 2, centered: true, step: [length - 0.09, 0, 0],
        stepParams: [{ axis: 0, param: 'length', scale: 1, add: -0.09 }] } },
    { name: 'bracket', shape: { kind: 'frame' }, offset: [length / 2 - 0.45, 0.035, -width / 2 - 0.03],
      offsetParams: [{ axis: 0, param: 'length', scale: 0.5, add: -0.45 }, { axis: 2, param: 'width', scale: -0.5, add: -0.03 }] },
    { name: 'housing', parent: 'bracket', offset: [0, 0, 0], collision: 'none', color: [0.95, 0.28, 0.03],
      shape: { kind: 'box', size: [0.055, 0.2, 0.05] } },
    { name: 'lens', parent: 'bracket', offset: [0, 0.065, 0.025], rotation: [1.57079633, 0, 0],
      collision: 'none', color: [0.09, 0.025, 0.012], shape: { kind: 'cylinder', radius: 0.018, height: 0.008 } },
  )
  return buildPackage(manifest, 'definePart(' + JSON.stringify(part) + ')')
}
