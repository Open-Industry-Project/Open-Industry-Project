// The reference includes the entire rig target packet and the packed
// solver and job tables, including missing-speed NaN sentinels.
export function motionPlacements(part) {
  return {
    routes: [
      part('agv', 'truck', {
        driveSpeed: 1.2, turnSpeed: 66, liftSpeed: 0.85, maxLiftHeight: 3.5, reverseRange: 3.5,
        commandTag: 'Route', executeTag: 'Go', doneTag: 'Parked', forkTag: 'Fork',
        waypoints: [[2.7, -1, 180, 0], [1.5, 4, 90, 1.2], [6.9, 4.1, 30, 2.45]],
      }, [2.7, 0, -1], Math.PI),
      part('agv', 'other', { waypoints: [], forkSpread: 0.43 }, [-3, 0, 2], -0.65),
    ],
    taughtRobot: [
      part('six-axis-robot', 'lift', {
        scale: 1.7, toolSizeX: 1.2 / 1.7, toolSizeZ: 1 / 1.7, cupPitchX: 0.2, cupPitchZ: 0.2,
        speed: 92, accel: 550, lineSpeed: 135, lineBlend: 15, blendDeg: 8,
        commandTag: 'ArmJob', executeTag: 'Start', resetTag: 'Reset', faultTag: 'Fault', out1Tag: 'ArmOut',
        jointSpeeds: [[120, 130, 140, 150, 160, 165]], jointAccels: [[900, 850, 650, 600, 550, 500]],
        pose: [[-6, -35, 80, 0, 50, 22]], waypoints: [[0, -21, 75, 20, 55, -3], [15, -35, 80, 0, 50, 20]],
        waypointNames: 'Clear\nPick', blendWaypoints: [[1]], jobNames: 'Load\nUnload\nPark',
        jobs: [[1, 1, 1, 0], [1, 1, 0, 1, 90], [2, 1, 1, 0]], pattern: [[2, 3, 4, 212, 190, 120, 45]],
      }, [2.7, 0.7, -1], Math.PI),
    ],
    robotTools: [
      part('six-axis-robot', 'left', { tool: 'gripper', toolSizeX: 0.8, toolSizeZ: 0.65, scale: 0.8,
        cupsEnabled: false, cupMarginX: 0.1, cupMarginZ: 0.2, pattern: [], payload: [[0.6, 0.22, 0.4]] }, [-3, 0, -2], 0.18),
      part('six-axis-robot', 'right', { tool: 'none', waypoints: [], pose: [], jointSpeeds: [], jointAccels: [] }, [3, 0, -2], -0.42),
    ],
  }
}
