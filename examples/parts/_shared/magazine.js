// The params and the tags of a magazine part, written once so every magazine part offers the same ones.
//
// The magazine itself is a rig link with `magazine` (a posable gripper array whose copies each hold one real item),
// and the host runs it: the queue, the dispense, the intake. A part's behavior only asks for an item
// (`ctx.dispense(link)`) and reports what the magazine says (`ctx.magazine(link)`). This module is that glue for a
// part driven by a program: a Dispense tag, Use, Auto dispense, and the Count / Empty / Full / Blocked / Busy tags.

/**
 * The params every magazine part has: what it stores, how many, how fast, and its tags. Spread them into the part's
 * own params. `product` is the product param the link's `magazine.partParam` names, `capacity` the param its
 * `array.count` names, and `feedSpeed` the one its `magazine.speedParam` names.
 */
export function magazineParams({ product = 'oip.box', settings = '', capacity = 8, maxCapacity = 20, speed = 0.3 } = {}) {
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
export function serveMagazine(ctx, link) {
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
