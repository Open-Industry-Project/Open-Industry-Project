/** Preserve slot numbers as live edits grow a component table. */
export function growColumn<T extends Uint8Array | Int32Array | Uint32Array | Float32Array | Float64Array>(
  column: T, capacity: number,
): T {
  const next = new (column.constructor as new (length: number) => T)(capacity)
  next.set(column)
  return next
}
