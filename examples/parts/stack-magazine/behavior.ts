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

// ---- from examples/parts/_shared/magazine.js ----
/**
 * The params every magazine part has: what it stores, how many, how fast, and its tags. Spread them into the part's
 * own params. `product` is the product param the link's `magazine.partParam` names, `capacity` the param its
 * `array.count` names, and `feedSpeed` the one its `magazine.speedParam` names.
 */
function magazineParams({ product = 'oip.box', settings = '', capacity = 8, maxCapacity = 20, speed = 0.3 } = {}) {
  return {
    product: { type: 'string', product: true, settings: 'productSettings', default: product, label: 'Stored product', group: 'Magazine', desc: 'The cargo part it holds, from the parts in the project. Fill places this product in every position, and the intake takes in only this product. Fit sizes the magazine to it.' },
    productSettings: { type: 'string', hidden: true, default: settings, label: 'Product settings', desc: 'Settings of the stored product, as JSON. Edited under Stored product.' },
    capacity: { type: 'number', default: capacity, min: 1, max: maxCapacity, step: 1, label: 'Capacity', group: 'Magazine', desc: 'How many items a full magazine holds.' },
    feedSpeed: { type: 'number', default: speed, min: 0.02, max: 2, step: 0.01, label: 'Feed speed (m/s)', group: 'Magazine', desc: 'How fast an item moves out to the outlet, and how fast the others move up behind it.' },
    autoDispense: { type: 'boolean', default: false, label: 'Auto dispense', group: 'Magazine', desc: 'With no program driving the dispense tag, let the next item out whenever the outlet is clear. Off, it dispenses only on Use or the tag.' },
    dispenseTag: { type: 'tag', dir: 'in', stType: 'BOOL', autoWhenDriven: true, default: '', label: 'Dispense tag (rising edge)', group: 'Comms', desc: 'Each rising edge lets ONE item out. Holding it true does not let out more. An edge during a dispense is counted and served after it, and a request while the outlet is blocked waits until it clears. Requests to an empty magazine are dropped.' },
    countTag: { type: 'tag', dir: 'out', stType: 'INT', default: '', label: 'Count tag', group: 'Comms', desc: 'How many items are in the magazine.' },
    emptyTag: { type: 'tag', dir: 'out', stType: 'BOOL', default: '', label: 'Empty tag', group: 'Comms', desc: 'True while the magazine holds nothing.' },
    fullTag: { type: 'tag', dir: 'out', stType: 'BOOL', default: '', label: 'Full tag', group: 'Comms', desc: 'True while every position holds an item.' },
    blockedTag: { type: 'tag', dir: 'out', stType: 'BOOL', default: '', label: 'Blocked tag', group: 'Comms', desc: 'True while an item of the stored product stands in the outlet, so the next one cannot come out.' },
    busyTag: { type: 'tag', dir: 'out', stType: 'BOOL', default: '', label: 'Busy tag', group: 'Comms', desc: 'True from a dispense request until the item is out and let go.' },
    dispensedTag: { type: 'tag', dir: 'out', stType: 'DINT', default: '', label: 'Dispensed count tag', group: 'Comms', desc: 'Running total of items let out.' },
  }
}

/**
 * One tick of a magazine part's tags: ask the magazine link `link` for an item on the program's edge (while a
 * program drives the tag), else on a Use or Auto dispense, and write what the magazine reports. Returns the
 * magazine's state, for a part that draws a pusher or a gate following the item.
 */
function serveMagazine(ctx, link) {
  const p = ctx.params
  const s = ctx.magazine(link)
  if (!s) return null
  if (p.dispenseTag && ctx.tagDriven(p.dispenseTag)) {
    if (ctx.rising(p.dispenseTag)) ctx.dispense(link)
  } else {
    if (ctx.used()) ctx.dispense(link)
    if (p.autoDispense && s.count > 0 && !s.blocked && !s.busy) ctx.dispense(link)
  }
  if (p.countTag) ctx.writeNumber(p.countTag, s.count)
  if (p.emptyTag) ctx.writeTag(p.emptyTag, s.empty)
  if (p.fullTag) ctx.writeTag(p.fullTag, s.full)
  if (p.blockedTag) ctx.writeTag(p.blockedTag, s.blocked)
  if (p.busyTag) ctx.writeTag(p.busyTag, s.busy)
  if (p.dispensedTag) ctx.writeNumber(p.dispensedTag, s.dispensed)
  return s
}

const MAX = 20 // most positions
const CLEAR = 0.012 // the guides stand this far off the item's faces
const GUIDE = 0.03 // guide angle leg
const PLATE = 0.012 // base plate thickness
const STAND = 0.8
const HEAD = 0.1 // the guides stand this far above a full stack

let pushX = 0 // the pusher's travel

definePart({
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
