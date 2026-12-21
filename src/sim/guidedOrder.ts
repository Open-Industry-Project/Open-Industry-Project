/** Only placed cases can start out of travel order. New releases always
 * follow that prefix in both tables. Keep the common identity map implicit. */
export function caseOrder(slots: number[]) {
  if (slots.every((slot, i) => slot === i)) return
  const poses = Uint32Array.from(slots), rows = new Uint32Array(slots.length)
  for (let i = 0; i < poses.length; i++) rows[poses[i]!] = i
  return { poses, rows }
}

export type CaseOrder = NonNullable<ReturnType<typeof caseOrder>>

/** The layout and earlier snapshots keep their original permutation. */
export function compactOrder(order: CaseOrder, removed: Uint32Array) {
  const next = new Uint32Array(order.rows.length)
  let kept = 0
  for (let i = 0; i < next.length; i++) if (!removed[i]) next[i] = kept++
  if (kept === next.length) return order
  const slots: number[] = []
  for (const i of order.poses) if (!removed[i]) slots.push(next[i]!)
  return caseOrder(slots)
}
