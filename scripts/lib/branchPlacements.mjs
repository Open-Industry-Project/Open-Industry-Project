// Contact placement exercises the curved wedges and their tangent stubs,
// the splayed deck prism and each family's contributions to neighbouring rails.
export function branchPlacements(part) {
  const arc = (...args) => part('curved-conveyor', 'bend', ...args)
  const rollers = (...args) => part('curved-roller-conveyor', 'curve', ...args)
  const spur = (...args) => part('spur-conveyor', 'spur', ...args)
  const angled = (...args) => part('spur-roller-conveyor', 'branch', ...args)
  const feed = position => part('box-spawner', 'feed', { boxesPerMinute: 30 }, position)
  const end = Math.PI / 2
  const turn = Math.PI / 3
  const lane = { width: 0.8, length: 4 }
  const right = [2, 0.8, 0.42 + Math.sin(turn)]
  return {
    arcDefault: [arc()],
    curvedRollers: [rollers({ innerRadius: 0.72, width: 0.88, sweepDeg: 62, frameHeight: 0.21,
      outerGuard: false, reverse: true, guardHeight: 0.24, speed: 1.35, friction: 0.36 }, [-3, 0.6, 2], 0.38)],
    arcDeep: [arc({ width: 1, height: 0.3, sweepDeg: 180, innerRadius: 1.2,
      speed: 1.5, runningTag: 'On', encoderTag: 'Travel', pulseTag: 'Pulse' }, [0, 0.8, 0]), feed([1.7, 1.3, -0.45])],
    arcBare: [arc({ width: 0.66, height: 0.1, innerGuard: false, outerGuard: false, sweepDeg: 35,
      fpmUnits: true, speedFpm: 140, encoderTag: 'Travel' }, [1, 2, 3], -1.1)],
    arcLeadIn: [part('roller-conveyor', 'a', lane, [1.4, 0.8, 2.085], end),
      arc({ innerRadius: 1, width: 0.8 }, [0, 0.8, 0]),
      part('belt-conveyor', 'z', { width: 0.8 }, [-0.17, 0.8, -1.4], Math.PI)],
    arcOpening: [part('belt-conveyor', 'line', { width: 0.8 }, [0.085, 0.8, 0]),
      rollers({ innerRadius: 1, width: 0.8 }, [0.6, 0.8, -0.402])],
    spurDefault: [spur()],
    spurSheared: [spur({ length: 3, width: 0.9, height: 0.23, speed: -1.2, friction: 0.52, angleFrontDeg: -35,
      angleBackDeg: -16, rightGuard: false, guardHeight: 0.23, conveyorCount: 10 }, [1, 0.95, -2], 0.58)],
    spurRollers: [angled({ width: 0.76, angleBackDeg: -40, angleFrontDeg: 0, frameHeight: 0.24,
      rollerClass: 'heavy', leftGuard: false, speed: 2, encoderTag: 'Distance' }, [-2, 1, 0.4], -0.72)],
    spurBare: [angled({ width: 0.7, angleBackDeg: 5, angleFrontDeg: 25, leftGuard: false, rightGuard: false },
      [0, 0.8, 0]), feed([-0.4, 1.3, 0])],
    spurButt: [part('roller-conveyor', 'line', lane, [-3, 0.8, 0]), angled({ width: 0.8 }, [0, 0.8, 0])],
    spurOnBelt: [part('belt-conveyor', 'line', { width: 0.8, segments: [[3.83, 0]] }, [0.085, 0.8, 0]),
      spur({ width: 0.8 }, right, turn)],
    spurOnRollers: [part('roller-conveyor', 'main', lane, [2, 0.8, 0]),
      angled({ width: 0.8, angleFrontDeg: -30 }, [2, 0.8, -right[2]], -turn)],
    spurMounted: [spur({ ...lane, angleFrontDeg: 20 }, [2, 0.8, 0]),
      part('diverter', 'push', { divertDistance: 0.8 }, [2, 0.6, 1.4635])],
  }
}
