// A single translated sleeve makes the shared binding use matrices for every
// mesh. Send diagonal scales and only the nonzero translations to the desktop.
export function compactAttachments(slots: Uint32Array, local: Float64Array):
  { scales: Float64Array; offsets: Float64Array } | undefined {
  const n = slots.length
  // The centered three-double form is already compact.
  if (!n || local.length !== 16 * n) return
  let translated = 0
  for (let i = 0; i < local.length; i += 16) {
    if (local[i + 1] !== 0 || local[i + 2] !== 0 || local[i + 3] !== 0 ||
        local[i + 4] !== 0 || local[i + 6] !== 0 || local[i + 7] !== 0 ||
        local[i + 8] !== 0 || local[i + 9] !== 0 || local[i + 11] !== 0 || local[i + 15] !== 1 ||
        !Number.isFinite(local[i]) || !Number.isFinite(local[i + 5]) || !Number.isFinite(local[i + 10]) ||
        !Number.isFinite(local[i + 12]) || !Number.isFinite(local[i + 13]) || !Number.isFinite(local[i + 14])) return
    if (local[i + 12] || local[i + 13] || local[i + 14]) translated++
  }
  // Both commands have the same header size. Each attachment takes 3 or 7 doubles.
  const scales = new Float64Array(3 * n), offsets = new Float64Array(4 * translated)
  for (let row = 0, at = 0; row < n; row++) {
    const i = row * 16
    scales[row * 3] = local[i]!
    scales[row * 3 + 1] = local[i + 5]!
    scales[row * 3 + 2] = local[i + 10]!
    const x = local[i + 12]!, y = local[i + 13]!, z = local[i + 14]!
    if (x || y || z) {
      offsets[at++] = row
      offsets[at++] = x
      offsets[at++] = y
      offsets[at++] = z
    }
  }
  return { scales, offsets }
}
