import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// The optimizer removes TANGENT from warehouse models. Guard both the
// warehouse materials and the attributes that the GLB decoder reads.
const read = (p: string): string => readFileSync(new URL(p, import.meta.url), 'utf8')
const warehouse = read('../render/scene/warehouse.ts')
const decoder = read('../render/scene/glb.ts')
const optimizer = read('../../scripts/optimize-assets.mjs')

/** models dressed by the warehouse - every one of them must still be stripped of TANGENT */
const DRESSED = ['Roof_A', 'Roof_B', 'Wall_A', 'Wall_B', 'Wall_C', 'Wall_D', 'DockDoor', 'AutoLeveler', 'ContainerTrailer']

/** the attributes DEAD_ATTRS lists for `model`, or null when the optimizer no longer names it */
function deadAttrs(model: string): string[] | null {
  const entry = optimizer.match(new RegExp(`\\['${model}',\\s*\\[([^\\]]*)\\]\\]`))
  const body = entry?.[1]
  if (body === undefined) return null
  return [...body.matchAll(/'([A-Z_0-9]+)'/g)].flatMap((m) => (m[1] === undefined ? [] : [m[1]]))
}

describe('dead-attribute strip: the runtime facts it rests on', () => {
  it('uses no normal maps on the warehouse or dock equipment', () => {
    expect(warehouse).toContain('dockDoor/DockDoor')
    expect(warehouse).toContain('building/Wall_A')
    expect(warehouse).not.toMatch(/\bnormal(Map|Texture)?\b/)
  })
  it('loads vertex normals without requesting tangents from the GLB', () => {
    expect(decoder).toContain("value('NORMAL')")
    expect(decoder).not.toMatch(/\bTANGENT\b/)
  })
  it('the optimizer still strips TANGENT from every model the warehouse dresses', () => {
    for (const model of DRESSED) expect(deadAttrs(model), `DEAD_ATTRS['${model}']`).toContain('TANGENT')
  })

  it('never strips TEXCOORD_0 - the UVs the runtime reapplies its maps onto', () => {
    expect(optimizer).toMatch(/const KEEP_ATTRS = \[[^\]]*'TEXCOORD_0'/)
    for (const [, body] of optimizer.matchAll(/\['[A-Za-z_0-9]+',\s*\[([^\]]*)\]\]/g))
      expect(body).not.toContain('TEXCOORD_0')
  })
})
