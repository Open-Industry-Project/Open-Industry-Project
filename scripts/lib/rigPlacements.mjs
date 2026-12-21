// Compare the contact compiler with world-space placements, including
// repeated links and separate overrides of the same part definition.
export function rigPlacements(part) {
  const placed = (kind, params, x = 1) => part(kind, kind + x, params, [x, 1, 2], 0.43)
  return {
    markings: [
      placed('floor-marking', { length: 9.5, width: 0.35, style: 'dashed' }),
      placed('bollards', { count: 12, radius: 0.1, spacing: 1.75 }, 8),
    ],
    hulls: [
      placed('shape', { shape: 'ramp', length: 2.2, width: 0.6, height: 0.35 }),
      placed('shape', { shape: 'cylinder', sides: 23, length: 1.3 }, 3),
      placed('shape', { shape: 'cone', sides: 13, width: 1.1 }, 4),
      placed('shape', { solid: false }, 5),
    ],
    controls: [
      placed('push-button', { tag: 'Start', momentary: false, normallyClosed: true }),
      placed('stack-light', { segments: 4, tag: 'Lamps' }, 3),
      placed('stack-light', { segments: 6, value: 18 }, 5),
    ],
    lightCurtain: [placed('light-curtain', { width: 2.25, fieldHeight: 1.1, fieldBottom: 0.4,
      tag: 'Safe', mutingLampTag: 'Muted' })],
    spectrum: [placed('color-sensor', { colorTag: 'Colour', maxRange: 1.5 })],
    barriers: [
      placed('fence', { length: 1.7, height: 1.6, omitPostEnd: true }),
      placed('guard-rail', { length: 2.2 }, 4),
      placed('fence', { length: 2.6, height: 2.2 }, 8),
    ],
    platform: [placed('platform', { length: 5, width: 2, height: 2.4, showRailings: false, showSupports: true })],
    stairs: [placed('stairs', { numSteps: 14, width: 1.35, showHandrails: false })],
    rack: [placed('rack', { numShelves: 5, length: 4, depth: 1.2, shelfSpacing: 1.7 })],
    gates: [
      placed('safety-gate', { length: 1.6, openAngle: 85, normallyClosed: true, tag: 'Entry' }),
      placed('blade-stop', { width: 1.3, raiseHeight: 0.13, tag: 'Stop' }, 5),
    ],
    sensorOffsets: [
      placed('diffuse-sensor', { bracketDrop: 0.12, maxRange: 1.45, normallyClosed: true, tag: 'Gate' }),
      placed('laser-sensor', { maxRange: 2.7 }, 2),
      placed('despawner', { height: 2.5, length: 1.7, width: 2.1, countTag: 'Total' }, 6),
    ],
  }
}
