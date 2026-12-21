// Exercise all six footprints, both pallet constructions and all three
// case patterns. The editor supplies the complete physical reference.
export function stockPlacements(part) {
  const footprints = ['1219x1016', '1200x800', '1200x1000', '1165x1165', '1100x1100', '1067x1067']
  const belt = () => part('belt-conveyor', 'belt', { segments: [[3.83, 0]], width: 0.8 }, [0.085, 0.8, 0])
  const carton = { length: 0.5, width: 0.36, height: 0.42, mass: 7, color: '#ef3012' }
  return {
    emptyFloor: [],
    floorBox: [part('box', 'carton', { color: '#ef3012' }, [0, 0.2, 0])],
    tiltedBox: [{ ...part('box', 'carton', carton, [0, 0.65, 0], 0.4), rotationX: 0.19, rotationZ: -0.1 }],
    sizedCases: [belt(), part('box', 'one', carton, [0.5, 1.01, 0]),
      part('box', 'two', { ...carton, color: '#119922' }, [1.2, 1.01, 0])],
    mixedCases: [belt(), part('box', 'one', {}, [0.5, 1, 0]), part('box', 'two', carton, [1.2, 1.01, 0])],
    besideBelt: [belt(), part('box', 'carton', carton, [1, 0.21, 2])],
    sizedFeed: [belt(), part('box-spawner', 'feed', { length: 0.5, width: 0.36, height: 0.42, mass: 7,
      boxColor: '#ef3012', countTag: 'Count', keepSpacing: true, release: 'enable' }, [1, 1.2, 0])],
    eyesOnly: [part('diffuse-sensor', 'eye', { tag: 'Hit', normallyClosed: true, maxRange: 4 }, [0, 0.5, -1]),
      part('color-sensor', 'color', { colorTag: 'Shade' }, [1, 0.5, -1])],
    markedEye: [part('diffuse-sensor', 'eye', { tag: 'Hit', mark: 'code' }, [0, 0.5, -1])],
    ...Object.fromEntries(footprints.map((size, i) => ['stack' + size, [
      part('unit-load', 'load', {
        size, courses: 2 + i % 3, caseHeight: 0.25, palletHeight: 0.144, mass: 189.5,
        caseColor: '#9f4e38', wrapped: i % 2 === 0, loadId: 'Batch ' + i, filmColor: '#19bcf6', filmOpacity: 0.35,
      }, [3, 0.5, -5], i % 2 === 0 ? Math.PI / 2 : -0.46),
      part('pallet', 'pallet', { size, height: 0.175, mass: 31.5, color: '#ebcf83' }, [0, 0.1, 1], 0.7),
    ]])),
    mixedStock: [
      part('box', 'case', { length: 0.35, color: '#801efa', mass: 1 }, [5, 0.2, 2]),
      part('unit-load', 'base', { wrapped: true, loadId: 'L-0001' }),
      part('unit-load', 'empty', { courses: 0, wrapped: true }, [8, 0, 0]),
      part('unit-load', 'top', { mass: 12, courses: 1, caseColor: '#339955' }, [0, 1.5, 0], Math.PI),
      part('box', 'default', { color: '#ffffff', mass: 10 }, [-1, 0.2, 4]),
    ],
    tiltedStock: [
      { ...part('unit-load', 'u', { courses: 1, caseHeight: 0.35, size: '1200x800' }, [2, 1.5, 0], -1.9),
        rotationX: 0.12, rotationZ: -0.21 },
      { ...part('box', 'case', { height: 0.44 }, [-2, 0.8, 1], 0.41), rotationX: -0.07, rotationZ: 0.1 },
    ],
    filedStock: [
      { ...part('box', 'a', {}, [0.3, 0.335, 0]), parent: 'cases' },
      part('unit-load', 'load', { wrapped: true, loadId: 'Out', courses: 2 }),
      { ...part('pallet', 'base', {}, [0, 0.0675, 0]), parent: 'load' },
      { type: 'group', id: 'cases', parent: 'load', position: [2, 3, 4], rotationY: 0.5 },
      { type: 'annotation', id: 'label', parent: 'cases', position: [1, 0, 1], rotationY: 0, text: 'Out' },
      { ...part('box', 'b', {}, [-0.3, 0.335, 0]), parent: 'cases' },
      part('box', 'loose', {}, [4, 0.2, 0]),
    ],
    fixedFeeds: [
      part('box-spawner', 'cartons', {
        boxesPerMinute: 80, length: 0.36, width: 0.44, height: 0.27, mass: 2.5, turn: -32,
        boxColor: '#fb7205', release: 'enable', runTag: 'Feed', countTag: 'Total', keepSpacing: true,
      }, [-2.4, 1.2, 3], 0.47),
      part('pallet-spawner', 'bases', {
        palletsPerMinute: 60, palletSize: '1200x800', mass: 33, palletColor: '#80391f', countTag: 'Bases',
      }, [1, 1, 4], Math.PI / 2),
      part('pallet-spawner', 'off', { disable: true, palletSize: '1165x1165' }, [3, 1, 4]),
    ],
  }
}
