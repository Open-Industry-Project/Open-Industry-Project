// A 0.28 m tread and 0.178 m rise put the eleventh step 3.08 m
// from the foot and 1.958 m above it. The deck replaces the landing.
export function structurePlacements(part) {
  const deck = (params = {}, y = 2, yaw = 0) => part('platform', 'deck',
    { length: 4, width: 4, height: y, ...params }, [0, y, 0], yaw)
  const flight = (id, x, z, yaw = 0, params = {}) => part('stairs', id,
    { numSteps: 11, width: 1.2, ...params }, [x, 0, z], yaw)
  return {
    stairOpening: [deck(), flight('flight', -5.08, 0.5)],
    stairReverse: [flight('flight', 5.08, -0.6, Math.PI), deck({}, 1.91)],
    stairOverlap: [deck(), flight('a', -0.4, 5.08, Math.PI / 2), flight('b', 0.55, 5.08, Math.PI / 2)],
    stairwell: [deck({ length: 6 }), flight('inside', -1.4, 0), flight('side', 0, 1.5, Math.PI / 2)],
    stairThrough: [deck({ showRailings: false }), flight('inside', 1.08, 0, Math.PI)],
    stairRotated: [deck({}, 2, Math.PI / 2), flight('flight', 0.2, 5.08, Math.PI / 2)],
    stairClear: [deck(), flight('flight', -5.08, 2.8)],
  }
}
