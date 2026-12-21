// Distinct positions and speeds exercise body remapping, rotated target
// poses and separate controls for two instances of the same station.
export function stationPlacements(part) {
  return {
    readStation: [
      part('barcode-scanner', 'scanner', {
        width: 0.9, surfaceHeight: 1, clearance: 0.6000000000000001, readDepth: 0.6, codeMark: 'SKU',
        readTag: 'ReadOk', countTag: 'Reads', codeTag: 'Code', labelTag: 'Label',
      }, [-1.5, 0, 1.4], Math.PI / 2),
      part('barcode-scanner', 'scanB', { showBeam: true, width: 1.15, surfaceHeight: 1.3 }, [2, 0.15, -1], 0.43),
    ],
    palletHandling: [
      part('pallet-dispenser', 'stack', { autoFeed: false, standHeight: 1.065, capacity: 6, stock: 3, liftSpeed: 0.25,
        dispenseTag: 'Drop', bayTag: 'Present', levelTag: 'Level', countTag: 'Sent' }, [1, 1.065, 2], 0.45),
      part('pallet-dispenser', 'euro', { autoRefill: true, palletSize: '1200x800', palletColor: '#945e6a', mass: 19,
        standHeight: 0.85, capacity: 4, stock: 2, forkTime: 0.45 }, [-4, 0.85, 1], Math.PI / 2),
    ],
    transferDecks: [
      part('chain-transfer', 'chains', { chains: 8, distance: 0.15, laneLength: 1.602, popupTag: 'Shift',
        speedTag: 'Speed' }, [1, 0.97, 2], Math.PI),
      part('chain-transfer', 'chainsFpm', { chains: 4, distance: 0.3, laneLength: 2.4, fpmUnits: true,
        speedFpmTag: 'Fpm', speedFpm: 140, raised: true, raiseTime: 1.2 }, [-2, 0.72, 1], -0.26),
    ],
    rotatingDecks: [
      part('turntable-conveyor', 'plate', { width: 1.6, standHeight: 1, speed: 0.8, rotationSpeedDeg: 60,
        angleTag: 'Turn', speedTag: 'Speed', doneTag: 'Done' }, [4, 1, -2], Math.PI / 2),
      part('turntable-conveyor', 'tilt', { width: 2.2, standHeight: 1.25, fpmUnits: true, speedFpm: 100,
        speedFpmTag: 'Fpm', deckAngleDeg: 25, enableTag: 'Enabled' }, [-4, 1.25, 1], 0.48),
    ],
    flexLine: [
      part('flex-conveyor', 'flex', { points: [[5.2, 0], [10.4, 0], [15.6, 0]], length: 15.6, width: 0.5,
        standHeight: 1, accumulate: true, meterGap: 0.65, releaseTag: 'Release', runTag: 'Go', fullTag: 'Full' }, [-8, 1, 0]),
    ],
    bentFlex: [
      part('flex-conveyor', 'bent', { points: [[3, 0], [6, 2.5], [9, 3]], length: 10, width: 0.65,
        standHeight: 0.92, fpmUnits: true, speedFpm: 120, speedFpmTag: 'Fpm', showBeam: true }, [-6, 0.92, 2], -0.71),
    ],
    guidedFlex: [
      part('flex-conveyor', 'rails', { sideGuides: true, width: 0.55, length: 10, points: [[3, 0], [7, 0], [10, 0]] }, [1, 1, 0], 0.38),
    ],
  }
}
