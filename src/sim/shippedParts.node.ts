/// <reference types="node" />
// This build's first-party parts, read from the repository and baked the way the app bakes its bundle
// (editor/parts/bundledPackageData.ts): the built-ins (rig.json with behavior.oips) and the first-party
// library parts (libraries/<library>/<dir>/{manifest.json, behavior.oips}). For the node-side tests that run parts
// against this build: the old-parts corpus (partCorpus.test.ts) and the listed library (libraryCorpus.test.ts).

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PartPackage } from '../core/parts/partPackage'
import { readBehaviorSource } from '../core/parts/oipSource'
import { buildPackage } from './buildPackage'
import type { PackageManifest } from './buildPackage'

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** Read the same canonical source in fixtures, benchmarks and the corpus. */
export function shippedBehavior(name: string, repo: string = REPO_ROOT): string {
  return folderBehavior(join(repo, 'examples', 'parts', name))
}

function folderBehavior(dir: string): string {
  const read = (file: string) => existsSync(join(dir, file)) ? readFileSync(join(dir, file), 'utf8') : undefined
  const behavior = readBehaviorSource(read('behavior.js') ?? read('behavior.ts'), read('behavior.oips'))
  if ('error' in behavior) throw Error(dir + ': ' + behavior.error)
  return behavior.source.replace(/\r\n/g, '\n')
}

export function libraryPart(library: string, name: string, repo: string = REPO_ROOT): PartPackage {
  const dir = join(repo, 'libraries', library, name)
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as PackageManifest
  return buildPackage(manifest, folderBehavior(dir))
}

export function shippedParts(repo: string = REPO_ROOT): PartPackage[] {
  const parts: PartPackage[] = []
  const root = join(repo, 'examples', 'parts')
  for (const e of readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory())) {
    const rig = join(root, e.name, 'rig.json')
    if (existsSync(rig)) parts.push(buildPackage(JSON.parse(readFileSync(rig, 'utf8')) as PackageManifest, shippedBehavior(e.name, repo)))
  }
  const libs = join(repo, 'libraries')
  for (const lib of existsSync(libs) ? readdirSync(libs, { withFileTypes: true }).filter((d) => d.isDirectory()) : []) {
    for (const e of readdirSync(join(libs, lib.name), { withFileTypes: true }).filter((d) => d.isDirectory())) {
      const dir = join(libs, lib.name, e.name)
      const manifest = join(dir, 'manifest.json')
      if (existsSync(manifest)) parts.push(libraryPart(lib.name, e.name, repo))
    }
  }
  return parts
}

// Pin the independent JavaScript references used by the migration and behavior tests.
const archived: Record<string, string> = {
  'agv': '23437-19pn7fq9kyh',
  'barcode-scanner': '15458-22b17euq9jb',
  'belt-conveyor': '92432-2aul1v0se38',
  'blade-stop': '16314-13nx7awd9dn',
  'bollards': '6584-3ujamixl4y',
  'box': '2871-1wgylx68t42',
  'box-spawner': '24129-2arnv6ym8sl',
  'chain-transfer': '24221-26mihm5ky1z',
  'color-sensor': '14160-2dz9kj4ts18',
  'curved-conveyor': '51062-1b367qavo6q',
  'curved-roller': '62013-2226is3lhwo',
  'despawner': '7666-2g72yy4en2b',
  'diffuse-sensor': '17995-4ptwrpi2xq',
  'diverter': '25124-1wl7hdsfv2b',
  'fence': '12813-1o1n4z3drx4',
  'flex-conveyor': '56466-131xer417ei',
  'floor-marking': '10569-1xazw8u77zc',
  'gantry': '29459-jbdlqmdvyu',
  'guardRail': '3169-1zenm00fp9s',
  'laser-sensor': '8251-232ssgyl3k',
  'light-curtain': '8555-2f81t4910xa',
  'pallet': '3543-t0fwz45t7t',
  'pallet-dispenser': '48850-1vnbldulxev',
  'palletSpawner': '10882-127dniv1lp6',
  'platform': '30088-kwjdqdbsem',
  'push-button': '23436-115w5lkf5kg',
  'rack': '35731-fu01ydmyp9',
  'roller-conveyor': '61068-gvkuka7lje',
  'safety-gate': '19861-14hnkcnt93o',
  'shape': '10209-d0eobnqnzh',
  'six-axis-robot': '44428-1mjow3vf2vx',
  'spur-conveyor': '70966-1wtu6amth6q',
  'spur-roller-conveyor': '73891-1bq4hvpnsyk',
  'stack-light': '10611-20ho94wprac',
  'stairs': '29356-137d9tpatuh',
  'stretch-wrapper': '28029-hfnwurvpkh',
  'turntable-conveyor': '67499-1kmaclveou4',
  'unit-load': '8784-2c1arpjo51r',
  'vision-camera': '5756-c21gg3y5ek',
}

export const archivedPartNames = Object.keys(archived)

export function archivedPart(name: string): PartPackage {
  const { id } = JSON.parse(readFileSync(join(REPO_ROOT, 'examples', 'parts', name, 'rig.json'), 'utf8'))
  return JSON.parse(readFileSync(join(REPO_ROOT, 'test-corpus', 'parts', id, archived[name] + '.json'), 'utf8'))
}

export function archivedBehavior(name: string): string {
  return archivedPart(name).behavior
}
