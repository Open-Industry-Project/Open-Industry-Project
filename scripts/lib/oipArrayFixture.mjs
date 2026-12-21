async function bankProject(vite, id, name, source) {
  const { buildPackage } = await vite.ssrLoadModule('/src/sim/buildPackage.ts')
  const { PROJECT_VERSION } = await vite.ssrLoadModule('/src/core/project/project.ts')
  const { SCENE_VERSION } = await vite.ssrLoadModule('/src/core/types/index.ts')
  const pkg = buildPackage({
    id, name,
    geometry: { kind: 'rig', links: [
      { name: 'base', shape: { kind: 'box', size: [0.3, 0.1, 0.2] }, offset: [0, 0.05, 0] },
    ], joints: [] },
  }, source)
  return {
    version: PROJECT_VERSION, name, packages: [pkg],
    scene: { version: SCENE_VERSION, parts: [
      { id: 'cell', type: 'part', packageId: pkg.id, position: [0, 0, 0], rotationY: 0, params: {} },
    ] },
    simHz: 100, stScanMs: 10,
  }
}

// The same authored project drives the editor, the worker and the native CLI.
// An inverted image returns through the PLC on the following step.
export async function arrayFixture(vite, { separateScalars = false } = {}) {
  const io = separateScalars
    ? Array.from({ length: 10_000 }, (_, i) =>
      `input eye${i}: bool = "Eye[${i}]"; output lamp${i}: bool = "Lamp[${i}]"; write lamp${i} = !eye${i};`).join('\n')
    : `input eyes: [bool; 10000] = "Eye";
       output lamps: [bool; 10000] = "Lamp";
       for i in 0..len(eyes) { write lamps[i] = !eyes[i]; }`
  return {
    ...await bankProject(vite, 'test.array-inversion', 'Array inversion', `oip Invert { ${io} }`),
    stProgram: `VAR_INPUT Lamp : ARRAY[0..9999] OF BOOL; END_VAR
      VAR_OUTPUT Eye : ARRAY[0..9999] OF BOOL; END_VAR
      VAR Scans : DINT; END_VAR
      Eye := Lamp;
      Scans := Scans + 1;`,
  }
}

// Both placements read the same four banks. Only their per-placement bias
// and output bindings differ. A wrong register or feedback alias changes
// the closed-form total, even if both backends make the same mistake.
export async function mixedFixture(vite) {
  const project = await bankProject(vite, 'test.mixed-banks', 'Mixed banks', `oip Banks {
    record Meter { value: number, live: bool }
    input gates: [bool; 2500] = "GateReq";
    input increments: [int; 2500] = "DeltaWords";
    input routing: [dint; 2500] = "LaneIndex";
    input levels: [real; 2500] = "LevelReq";
    output active: [bool; 2500] = "ActiveA";
    output echo: [int; 2500] = "EchoA";
    output total: [dint; 2500] = "TotalA";
    output reading: [real; 2500] = "ReadingA";
    param bias: number = 1;
    state meters: [Meter; 2500] = [Meter(0, false); 2500];
    for i in 0..len(meters) {
      next meters[i].live = gates[i];
      next meters[i].value = meters[i].value + increments[i] + bias;
      write active[i] = meters[i].live;
      write echo[i] = increments[i];
      write total[i] = previous(total)[i] + meters[i].value;
      write reading[i] = levels[routing[i]] + bias;
    }
  }`)
  const a = project.scene.parts[0]
  const b = { ...a, id: 'second', position: [1, 0, 0],
    params: { bias: 5, active: 'ActiveB', echo: 'EchoB', total: 'TotalB', reading: 'ReadingB' } }
  return {
    ...project, scene: { ...project.scene, parts: [a, b] },
    stProgram: `VAR_INPUT
        ActiveA, ActiveB : ARRAY[0..2499] OF BOOL;
        EchoA, EchoB : ARRAY[0..2499] OF INT;
        TotalA, TotalB : ARRAY[0..2499] OF DINT;
        ReadingA, ReadingB : ARRAY[0..2499] OF REAL;
      END_VAR
      VAR_OUTPUT
        GateReq : ARRAY[0..2499] OF BOOL;
        DeltaWords : ARRAY[0..2499] OF INT;
        LaneIndex : ARRAY[0..2499] OF DINT;
        LevelReq : ARRAY[0..2499] OF REAL;
      END_VAR
      VAR Scans : DINT; END_VAR
      Scans := Scans + 1;
      DeltaWords[2499] := -3;
      GateReq[2499] := Scans MOD 2 = 0;
      LaneIndex[2499] := 1249;
      LaneIndex[2498] := 70000;
      LevelReq[1249] := -0.25;`,
  }
}
