// Stack Magazine — a vertical chute of real items, the bottom one pushed out sideways on a request.
//
// The items stand on top of each other between four corner guides. They are held by the magazine link `slot` (a rig
// link with `magazine`, which the host runs): one copy per item, so nothing is deleted or made to stand in for it. A
// dispense pushes the bottom item out along +X onto whatever stands there (a conveyor at the magazine's height), lets
// it go, and the stack moves down one item. An item dropped into the chute from above lands on the stack and is
// taken in at the top. This part draws the chute and the pusher, and serves the tags (_shared/magazine.js).
//
// The part frame: the origin is the surface the bottom item stands on (put it level with the conveyor it feeds), +X
// the way items come out. The stored product is any cargo part in the project (Stored product); Fit, in the
// Inspector, sizes the chute and the pitch to it.
//
// This is the part's source. `npm run build-parts` writes behavior.ts and rig.json from it.

import { magazineParams, serveMagazine } from '../_shared/magazine.js'

// 8 decimals, near-zero to 0: the rounding rig.json's derived numbers carry
const r8 = (n) => (Math.abs(n) < 1e-9 ? 0 : +n.toFixed(8))
const srgb = (code) => {
  const h = code.replace('#', '')
  const lin = (i) => { const c = parseInt(h.slice(i, i + 2), 16) / 255; return +(c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)).toFixed(4) }
  return [lin(0), lin(2), lin(4)]
}

const MAX = 20 // most positions
const GAP = 0.003 // a held item stands this far above the one under it, so the stack never rubs
const CLEAR = 0.012 // the guides stand this far off the item's faces
const OUT = 0.02 // how far past the chute's front the pushed item is let go
const GUIDE = 0.03 // guide angle leg
const PLATE = 0.012 // base plate thickness
const STAND = 0.8
const HEAD = 0.1 // the guides stand this far above a full stack
const MOUTH = 0.3 // a loose item is seen this far above a full stack, on its way in
const POSITIONS = Array.from({ length: MAX }, (_, i) => `slot#${i}`)

let pushX = 0 // the pusher's travel

definePart({
  manifest: {
    id: 'oip.stack-magazine',
    name: 'Stack Magazine',
    category: 'Equipment',
    // what it stores: the product its Stored product param picks, one per position, bottom first. Fit sizes the
    // chute to the product: its length along X, its width, and its height as the pitch of the stack
    holds: {
      part: 'oip.box',
      partParam: 'product',
      positions: POSITIONS,
      limitParam: 'capacity',
      fit: [
        { param: 'itemLength', axis: 0 },
        { param: 'itemWidth', axis: 2 },
        { param: 'pitch', axis: 1, add: GAP },
      ],
    },
    materials: [
      { id: 'frame', color: srgb('#3a6ea5'), metalness: 0.2, roughness: 0.55 },
      { id: 'guide', color: srgb('#c9cdd2'), metalness: 0.5, roughness: 0.35 },
      { id: 'dark', color: srgb('#26292d'), metalness: 0.2, roughness: 0.6 },
      { id: 'pusher', color: srgb('#f2bd0f'), metalness: 0.1, roughness: 0.5 },
    ],
  },
  rig(p) {
    const L = p.itemLength, W = p.itemWidth, P = p.pitch
    return {
      links: [
        // the magazine: a posable gripper array, one copy per item, each at the centre of the item it holds. The
        // bottom item goes out along +X, past the chute's front, and is let go there
        {
          name: 'slot',
          shape: { kind: 'frame' },
          offset: [0, r8(P / 2), 0],
          grip: { zone: { size: [r8(L * 0.6), r8(P * 0.6), r8(W * 0.6)] } },
          array: { count: 'capacity', step: [0, P, 0], posable: true },
          magazine: {
            part: 'oip.box',
            partParam: 'product',
            out: 'xPlus',
            travel: 0.3 + OUT,
            travelParam: { param: 'itemLength', add: OUT },
            speedParam: { param: 'feedSpeed' },
            outlet: 'outlet',
            intake: 'chute',
          },
        },
        // the chute: where a loose item is taken in (it falls onto the stack), from the plate to a little above a
        // full stack. No higher, so an item passing overhead is not counted
        { name: 'chute', hidden: true, collision: 'none', shape: { kind: 'box', size: [r8(L * 0.8), r8(P * p.capacity + MOUTH), r8(W * 0.8)] }, offset: [0, r8(P * p.capacity * 0.5 + MOUTH / 2), 0], zone: { size: [r8(L * 0.8), r8(P * p.capacity + MOUTH), r8(W * 0.8)] } },
        // the outlet: where a pushed item is let go. Something standing in it blocks the next dispense
        { name: 'outlet', hidden: true, collision: 'none', shape: { kind: 'box', size: [r8(L * 0.8), r8(P * 0.8), r8(W * 0.8)] }, offset: [r8(L + OUT), r8(P / 2), 0], zone: { size: [r8(L * 0.8), r8(P * 0.8), r8(W * 0.8)] } },
        // the pusher plate, behind the bottom item, on a slide along +X
        { name: 'pusher', shape: { kind: 'frame' }, offset: [r8(-L / 2 - CLEAR), 0, 0] },
        // the base plate the stack stands on: solid, so a loose item put into an empty chute lands on it. The guides
        // are drawn only: nothing keeps an item pushed sideways in the chute
        { name: 'plate', hidden: true, shape: { kind: 'box', size: [r8(L + 2 * CLEAR + 0.06), PLATE, r8(W + 2 * CLEAR + 0.06)] }, offset: [0, -PLATE / 2, 0] },
      ],
      joints: [
        { name: 'push', link: 'pusher', type: 'prismatic', axis: [1, 0, 0], min: 0, max: r8(L + OUT + 0.01) },
      ],
      bounds: { length: r8(L + 2 * CLEAR + 0.2), width: r8(W + 2 * CLEAR + 0.12), top: r8(P * p.capacity + HEAD + 0.05), bottom: r8(-p.standHeight), centerX: -0.05 },
    }
  },
  interactive: true, // Use lets one item out
  joints: ['push'],
  params: {
    ...magazineParams({ settings: '{"length":0.3,"width":0.2,"height":0.15,"mass":2}', capacity: 8, maxCapacity: MAX }),
    itemLength: { type: 'number', default: 0.3, min: 0.03, max: 1.2, step: 0.005, label: 'Item length (m)', group: 'Chute', desc: 'The stored item along the push direction (X). The guides stand just outside it. Fit sets it from the product.' },
    itemWidth: { type: 'number', default: 0.2, min: 0.03, max: 1.2, step: 0.005, label: 'Item width (m)', group: 'Chute', desc: 'The stored item across the push direction (Z). Fit sets it from the product.' },
    pitch: { type: 'number', default: 0.153, min: 0.01, max: 0.6, step: 0.001, label: 'Pitch (m)', group: 'Chute', desc: 'Height of one item in the stack, with a few mm between items. Fit sets it from the product.' },
    standHeight: { type: 'number', default: STAND, min: 0.2, max: 2, step: 0.01, label: 'Stand height (m)', group: 'Chute', desc: 'Height of the surface the bottom item stands on, above the floor. Put it level with the conveyor the magazine feeds.' },
    frameColor: { type: 'color', default: '#3a6ea5', label: 'Frame color', group: 'Colors', desc: 'Paint of the stand and the base plate.' },
  },
  geometry(g, p) {
    const num = (v, d) => (typeof v === 'number' && isFinite(v) ? v : d)
    const L = num(p.itemLength, 0.3), W = num(p.itemWidth, 0.2), P = num(p.pitch, 0.153)
    const cap = Math.max(1, Math.round(num(p.capacity, 8)))
    const sh = num(p.standHeight, STAND)
    const gx = L / 2 + CLEAR, gz = W / 2 + CLEAR
    const top = P * cap + HEAD
    const frame = [], guide = [], dark = [], pusher = []
    // base plate, and four legs with feet to the floor
    frame.push(g.bevelBox([L + 2 * CLEAR + 0.06, PLATE, W + 2 * CLEAR + 0.06], [0, -PLATE / 2, 0], 0.003))
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
      frame.push(g.box([0.04, sh - PLATE, 0.04], [sx * (gx + 0.0), -PLATE - (sh - PLATE) / 2, sz * gz]))
      dark.push(g.box([0.08, 0.01, 0.08], [sx * gx, -sh + 0.005, sz * gz]))
    }
    // the corner guides: an angle at each corner. The front two start above the bottom item, so it can be pushed out
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
      const y0 = sx > 0 ? P * 1.05 : 0
      guide.push(g.box([0.004, top - y0, GUIDE], [sx * (gx + 0.002), (y0 + top) / 2, sz * (gz - GUIDE / 2 + 0.004)]))
      guide.push(g.box([GUIDE, top - y0, 0.004], [sx * (gx - GUIDE / 2 + 0.004), (y0 + top) / 2, sz * (gz + 0.002)]))
    }
    // a ring at the top tying the guides, and a flared mouth to drop items into
    for (const sz of [-1, 1]) frame.push(g.box([2 * gx + 0.04, 0.02, 0.02], [0, top + 0.01, sz * (gz + 0.01)]))
    // the pusher: a cylinder behind the chute and the plate it drives (the plate rides the 'pusher' link)
    dark.push(g.cylinder(0.025, 0.25, [-gx - 0.16, P * 0.5, 0], { axis: 'x' }))
    dark.push(g.box([0.02, 0.08, 0.08], [-gx - 0.03, P * 0.5, 0]))
    pusher.push(g.bevelBox([0.012, P * 0.7, W * 0.8], [-0.006, P * 0.5, 0], 0.002))
    pusher.push(g.cylinder(0.01, 0.2, [-0.11, P * 0.5, 0], { axis: 'x' }))
    return [
      { desc: g.merge(...frame), material: 'frame', colorParam: 'frameColor' },
      { desc: g.merge(...guide), material: 'guide' },
      { desc: g.merge(...dark), material: 'dark' },
      { desc: g.merge(...pusher), material: 'pusher', link: 'pusher' },
    ]
  },
  step(ctx) {
    const p = ctx.params
    const s = serveMagazine(ctx, 'slot')
    // the pusher follows the bottom item out, and goes back once it is let go
    const want = s && s.going > 0 && s.front ? Math.max(0, s.front[0]) : 0
    pushX = ctx.approach(pushX, want, Math.max(0.01, p.feedSpeed) * 2 * ctx.dt)
    ctx.joints.push = pushX
  },
})
