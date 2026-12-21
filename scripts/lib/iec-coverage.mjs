// The public edition preview identifies subjects. Each row links to the examples that actually run.
// The probes are ours, and their count is not the number of features in the standard.
const areas = [
  ['Lexical rules', ['case-insensitive', 'literals', 'comments', 'pragma', 'bool-0-1', 'ampersand'], 'Pragmas are preserved without executing their contents.'],
  ['Numbers and bit strings', ['wide-case', 'integer-families', 'wide-integers', 'real-lreal', 'partial-access'], 'Partial fields are numbered from the least significant end.'],
  ['Text and characters', ['wide-text-store', 'string-bytes', 'length-units', 'string', 'string-order', 'wstring', 'wstring-literal', 'wstring-convert', 'characters', 'unicode', 'string-library'], 'Unicode capacity and position rules are simulator choices.'],
  ['Durations and calendars', ['rtc', 'time', 'calendar', 'time-library', 'ltime', 'ldt', 'calendar-parts'], 'Long timestamps use signed 64-bit nanoseconds from 1970.'],
  ['Derived data', ['wide-subrange', 'type-alias', 'type-defaults', 'enum-default', 'struct', 'array', 'named-array-type', 'enum', 'qualified-enum', 'inline-enum', 'subrange', 'struct-field-default', 'struct-init', 'struct-copy', 'variable-array', 'variable-grid', 'variable-method'], 'Open dimensions are supported on VAR_IN_OUT parameters. Actual bounds must fit DINT.'],
  ['Declarations and initialization', ['var-global', 'var-external', 'multi-name-decl', 'constant', 'constant-bounds', 'retain'], 'A warm restart after a compatible edit preserves retained data. Reload starts cold.'],
  ['I/O and addressing', ['located', 'located-memory', 'direct-address', 'wide-address'], 'Long-word addresses are available inside the controller. The scene cannot bind a 64-bit I/O location.'],
  ['Calls and parameters', ['generic-function', 'generic-derived', 'specialized-library', 'reference-output', 'function', 'function-block', 'formal-function-call', 'function-inout', 'var-in-out', 'struct-io', 'edge-inputs', 'fb-shadow', 'positional-fb-args', 'global-fb', 'fb-array', 'fb-in-struct', 'omitted-input'], 'Array arguments can supply bounds at run time. Function in-out arguments must be writable variables.'],
  ['Library operations', ['assert', 'omitted-standard', 'standard-fbs', 'typed-counters', 'standard-named-args', 'conversions', 'comparison-chain', 'validation', 'packed-decimal', 'calendar-extra'], 'Includes numeric validation, packed decimal and calendar functions. ASSERT faults a simulation scan on FALSE.'],
  ['Objects and references', ['block-accessors', 'property-accessors', 'nested-reference', 'ref-pins', 'reference-array-result', 'method', 'extends', 'class', 'method-struct-result', 'interface', 'interface-array', 'ref-to', 'reference-array', 'function-reference', 'function-ref-result', 'function-iface-result', 'reference-field', 'interface-field', 'method-reference', 'method-interface'], 'Functions and methods cannot return a reference to a temporary. Reference inputs and outputs are checked for lifetime and type.'],
  ['Name resolution', ['namespace'], 'PROGRAM, CONFIGURATION and VAR_GLOBAL stay at the top level.'],
  ['Structured Text', ['if', 'case', 'for', 'while-repeat', 'exit-continue-return', 'power-operator'], 'Loops have a scan watchdog.'],
  ['Ladder Diagram', ['generic-ladder', 'ld-function-outputs', 'ld-seal-in', 'ld-edge-set-reset', 'ld-fb-box', 'ld-function-box', 'ld-function-inout', 'ld-compare-starts-rung', 'ld-jump-return', 'ld-compare-in-series', 'ld-backward-jump', 'ld-operator-box', 'ld-program'], 'Examples use the simulator’s textual representation of rungs.'],
  ['Function Block Diagram', ['fbd-function-outputs', 'fbd-network', 'fbd-feedback', 'fbd-function-inout'], 'Boxes execute in source order. Feedback can read the previous scan.'],
  ['Sequential Function Chart', ['sfc-step', 'sfc-qualifier', 'sfc-parallel', 'sfc-duration-variable'], 'The probes exercise selected transitions, forks, joins and actions.'],
  ['Scheduling and communication', ['program-field', 'program-inout', 'mixed-task', 'block-task', 'program-pou', 'configuration', 'configuration-body', 'untasked-program', 'event-task', 'program-wiring', 'multiple-resources', 'program-record', 'program-array', 'program-subrange', 'parcel-check', 'parcel-route'], 'Resources share a controller. Programs exchange scalars, arrays and structures. Scans run to completion.'],
  ['Motion library', ['plcopen-motion'], 'The PLCopen motion example is a separate simulator library.'],
  ['Compatibility examples', ['il-operator-name', 'implicit-global-read', 'block-end-semicolon', 'dotted-enum', 'empty-argument', 'interface-boilerplate', 'library-type', 'enum-base-type', 'persistent', 'string-capacity-constant', 'incomplete-address', 'ld-edge-coil', 'ld-after-coil'], 'These forms are accepted here. Some are rewritten on export or cannot be read by other tools.'],
  ['Concurrent access', ['mutex', 'mutex-shared', 'semaphore-methods', 'semaphore'], 'The simulator runs tasks in sequence. A blocking request that would wait faults the scan. Try operations return FALSE instead.'],
  ['Access paths and configuration initialization', ['access-group', 'access-path', 'config-address', 'config-subrange'], 'VAR_ACCESS exposes scalar locations and individual members of arrays and structures. VAR_CONFIG initializes instances and completes addresses.'],
]

// Independent expected values. Each entry applies optional inputs, takes one scan, and reads named outputs.
// Restart entries inspect the state before the next scan.
const traces = {
  'variable-array': [{ expect: { x: 9, y: 11, 'a[-2]': 3, 'b[5]': 7 } }, { expect: { x: 12, y: 13 } }],
  'variable-grid': [{ expect: { x: 17, y: 17, 'a[2,-3]': 17, 'b[0,8]': 17 } }, { expect: { x: 34, y: 34 } }],
  'variable-method': [{ expect: { x: -1, y: 10 } }],
  'reference-field': [{ expect: { x: 7, 'b.n': 7 } }],
  'interface-field': [{ expect: { x: 42 } }],
  'method-reference': [{ expect: { x: 6 } }],
  'method-interface': [{ expect: { x: 9 } }],
  semaphore: [
    { input: { Take: false, Drop: false }, expect: { held: false } },
    { input: { Take: true }, expect: { held: true } },
    { input: { Take: false }, expect: { held: true } },
    { input: { Take: true, Drop: true }, expect: { held: true } },
    { input: { Take: false }, expect: { held: false } },
  ],
  validation: [{ expect: { good: true, bad: false, decimalOk: true, badDigit: false } }],
  'packed-decimal': [{ expect: { packed: 17767, decoded: 4567, truncated: -3, rounded: -4 } }],
  'calendar-extra': [{ expect: { weekday: 4, stamp: '1709164800000000001' } }],
  'program-record': [{ expect: { 'latest.id': 1, 'B.total': 15 } }, { expect: { 'B.total': 16 } }],
  'program-array': [{ expect: { 'source[0]': 2, 'dest[0]': 6, result: 1 } }],
  'access-path': [{ expect: { Count: 42, 'Line.n': 42 } }, { expect: { Count: 43 } }],
  'config-address': [{ input: { '%IX0.0': true }, expect: { '%QX0.1': true } }, { input: { '%IX0.0': false }, expect: { '%QX0.1': false } }],
  'ld-function-inout': [{ expect: { n: 4, result: 8 } }, { expect: { n: 8, result: 16 } }],
  'fbd-function-inout': [{ expect: { n: 4, result: 8 } }, { expect: { n: 8, result: 16 } }],
  'il-operator-name': [{ expect: { ADD: 1 } }],
  'implicit-global-read': [{ expect: { n: 6 } }],
  'block-end-semicolon': [{ expect: { 'p.x': 3 } }],
  'dotted-enum': [{ expect: { n: 1 } }],
  'empty-argument': [{ expect: { et: 0 } }, { dt: 0.5, expect: { et: 500 } }],
  'interface-boilerplate': [{ expect: { empty: true } }],
  'library-type': [{ expect: { 'p.count': 1, first: 0, second: 1 } }],
  'enum-base-type': [{ expect: { m: 10 } }],
  persistent: [{ expect: { count: 8 } }, { restart: 'warm', expect: { count: 8 } }, { restart: 'cold', expect: { count: 7 } }],
  'string-capacity-constant': [{ expect: { s: '12345678901234567890', t: '12345678901234567890abc' } }],
  'incomplete-address': [{ expect: { start: false, 'cyl1.command': true } }],
  'ld-edge-coil': [{ input: { A: true }, expect: { Q: true } }, { expect: { Q: false } }],
  'ld-after-coil': [{ input: { A: true }, expect: { X: true, Y: false } }, { input: { B: true }, expect: { X: true, Y: true } }],
  'exit-continue-return': [{ expect: { n: 6, i: 8 } }],
  'fb-shadow': [{ expect: { q: true } }],
  'positional-fb-args': [{ expect: { 't.Q': false } }, { dt: 1, expect: { 't.Q': true } }],
  'fb-array': [{ input: { 'eyes[1]': true } }, { dt: 3, expect: { 'jam[1]': true, 'jam[2]': false } }],
  'fb-in-struct': [{ expect: { open: false } }, { dt: 0.5, expect: { open: true } }],
  'struct-copy': [{ input: { 'a.id': 9, 'track[0].id': 2 }, expect: { 'b.id': 9, 'track[1].id': 2 } }],
  'struct-io': [{ expect: { n: 7, 'copy.id': 7 } }],
  'function-inout': [{ expect: { n: 1, result: 2 } }, { expect: { n: 2, result: 4 } }],
  'formal-function-call': [{ expect: { n: 7 } }],
  'plcopen-motion': [{ expect: { 'pwr.Status': true, 'mv.Busy': true } }],
  'standard-named-args': [{ expect: { n: 10, t: 'onv' } }],
  'omitted-input': [{ expect: { n: 42 } }],
  'qualified-enum': [{ expect: { m: 1 } }],
  'multi-name-decl': [{ expect: { x: 6, z: 3 } }],
  constant: [{ expect: { n: 100 } }],
  'global-fb': [{ expect: { q: false } }, { dt: 1, expect: { q: true } }],
  struct: [{ input: { 'p.inner.a': 3, 'p.data[2]': 5 }, expect: { n: 8 } }],
  array: [{ expect: { n: 0, 'grid[1,1]': 2 } }],
  subrange: [{ expect: { p: 60 } }],
  'wide-integers': [{ expect: { total: '9007199254740994', count: 1, mask: '4611686018427387904' } }],
  'real-lreal': [{ expect: { l: Math.fround(0.4) } }],
  time: [{ expect: { u: 90500, n: 90500 } }],
  'time-library': [{ expect: { b: 1500, t: 43203000 } }],
  string: [{ expect: { n: 9, s: 'line\nmore' } }],
  'string-order': [{ expect: { q: true, lo: 'abc' } }],
  wstring: [{ expect: { n: 2, q: true } }],
  'wstring-literal': [{ expect: { w: 'say "hi" é\n' } }],
  'wstring-convert': [{ expect: { s: 'abc', w: 'abc' } }],
  literals: [{ expect: { h: 255, bits: 170, oct: 15, typed: 5 } }],
  'bool-0-1': [{ expect: { Q: true } }],
  ampersand: [{ input: { a: true, b: true }, expect: { q: true } }],
  comments: [{ expect: { n: 1 } }],
  'edge-inputs': [{ input: { sig: true }, expect: { 'c.n': 1 } }, { expect: { 'c.n': 1 } }],
  'var-external': [{ expect: { Shared: 1 } }],
  located: [{ input: { '%IX100.0': true }, expect: { '%QX100.0': false } }, { input: { '%IX100.0': false }, expect: { '%QX100.0': true } }],
  'direct-address': [{ input: { '%IX0.0': true }, expect: { '%QX0.1': true } }, { input: { '%IX0.0': false }, expect: { '%QX0.1': false } }],
  'wide-address': [{ expect: { top: 0xfedcba98 } }],
  'located-memory': [{ expect: { Count: 1, Flag: false } }],
  'program-pou': [{ expect: { n: 1 } }],
  configuration: [{ expect: { 'A.n': 1, 'B.n': 1 } }],
  'untasked-program': [{ expect: { 'A.n': 1, 'Always.n': 1 } }],
  'configuration-body': [{ expect: { n: 1 } }],
  'type-alias': [{ expect: { n: 0 } }],
  'named-array-type': [{ expect: { 'a[3]': 3 } }],
  'constant-bounds': [{ expect: { 'eyes[3]': true } }],
  'struct-init': [{ expect: { 'p.dest': 4, 'lane[2].id': 2 } }],
  'sfc-qualifier': [{ expect: { running: true, pulses: 1 } }, { dt: 0.1, expect: { pulses: 1, alert: false } }, { dt: 1, expect: { alert: true } }],
  'method-struct-result': [{ expect: { 'box.id': 7 } }],
  'interface-array': [{ expect: { x: 0 } }],
  'inline-enum': [{ expect: { n: 1 } }],
  'ld-edge-set-reset': [{ input: { Eye: true, Button: true }, expect: { Jam: true } }, { input: { Clear: true }, expect: { Jam: false } }],
  'ld-fb-box': [{ input: { Run: true }, expect: { Late: false } }, { dt: 2, expect: { Late: true } }],
  'ld-compare-starts-rung': [{ input: { Step: 10 }, expect: { Step: 20 } }],
  'ld-operator-box': [{ input: { Go: true, a: true, b: true }, expect: { c: true } }],
  'ld-jump-return': [{ input: { Skip: true, A: true }, expect: { B: false, C: true } }],
  'ld-program': [{ input: { Start: true }, expect: { Motor: true } }],
  'case-insensitive': [{ expect: { Motor: true } }],
  pragma: [{ expect: { n: 2 } }],
  'integer-families': [{ expect: { i: 1, ui: 1 } }],
  'partial-access': [{ expect: { hi: 0x123400fe } }],
  characters: [{ expect: { x: 65, y: 937 } }],
  unicode: [{ expect: { n: 2, s: '😀é' } }],
  conversions: [{ expect: { i: 42, w: 7, s: '7' } }],
  'comparison-chain': [{ expect: { q: true, n: 6 } }],
  'standard-fbs': [{ expect: { 't.Q': false } }, { dt: 1, expect: { 't.Q': true, 'cu.CV': 1 } }],
  'typed-counters': [{ input: { pulse: true }, expect: { 'parts.CV': 1, 'total.CV': 1 } }],
  'string-library': [{ expect: { at: 7, part: 'Xello world' } }],
  calendar: [{ expect: { gap: 34200000 } }],
  ltime: [{ expect: { t: 500001 } }],
  ldt: [{ expect: { gap: 1 } }],
  enum: [{ expect: { n: 1 } }],
  'struct-field-default': [{ expect: { s: 4.5 } }],
  'var-global': [{ expect: { n: 5 } }],
  retain: [{ expect: { count: 1, step: 1 } }, { restart: 'warm', expect: { count: 1, step: 0 } }, { restart: 'cold', expect: { count: 0, step: 0 } }],
  function: [{ expect: { r: 42 } }],
  'function-block': [{ expect: { lamp: true } }],
  'var-in-out': [{ expect: { 'data[4]': 4 } }],
  method: [{ expect: { r1: 10 } }],
  extends: [{ expect: { a: 18 } }],
  class: [{ expect: { v: 1 } }, { expect: { v: 2 } }],
  interface: [{ expect: { x: 2 } }],
  'calendar-parts': [{ expect: { gap: 123000000 } }],
  'reference-array': [{ expect: { n: 7, same: true } }],
  'function-ref-result': [
    { expect: { a: 3, b: 9, first: 9, second: 3, same: true, empty: true } },
    { expect: { a: 4, b: 10, first: 10, second: 4 } },
    { restart: 'cold', expect: { a: 2, b: 8 } },
    { expect: { a: 3, b: 9, same: true, empty: true } },
  ],
  'function-iface-result': [{ expect: { a: 53, b: 53, empty: true } }],
  'function-reference': [{ expect: { v: 3 } }],
  'ref-to': [{ expect: { ok: true, 'zones[2].id': 9 } }],
  namespace: [{ expect: { 'Task1.answer': 42 } }],
  'type-defaults': [{ expect: { total: 22 } }],
  'enum-default': [{ expect: { active: true } }],
  if: [{ input: { n: 5 }, expect: { q: 1 } }, { input: { n: 11 }, expect: { q: 2 } }],
  case: [{ input: { n: 7 }, expect: { q: 2 } }],
  for: [{ expect: { sum: 30 } }],
  'while-repeat': [{ expect: { i: 5, j: 5 } }],
  'power-operator': [{ expect: { a: 1024 } }],
  'ld-compare-in-series': [{ input: { A: true, n: 6 }, expect: { Q: true } }, { input: { A: false }, expect: { Q: false } }],
  'ld-backward-jump': [{ expect: { n: 3 } }],
  'ld-seal-in': [{ input: { Start: true }, expect: { Motor: true } }, { input: { Start: false }, expect: { Motor: true } }, { input: { Stop: true }, expect: { Motor: false } }],
  'ld-function-box': [{ input: { Go: true }, expect: { n: 1 } }, { input: { Go: false }, expect: { n: 1 } }],
  'fbd-network': [{ input: { Eye: true, Run: true }, expect: { Blocked: true, Jam: false } }, { dt: 2, expect: { Jam: true } }],
  'fbd-feedback': [{ expect: { n: 1 } }, { expect: { n: 2 } }],
  'sfc-parallel': [{ expect: { joined: 1 } }, { expect: { joined: 1 } }, { dt: 0.499, expect: { joined: 1 } }, { dt: 0.001, expect: { joined: 2 } }],
  'sfc-duration-variable': [{ expect: { done: false } }, { dt: 1, expect: { done: true } }],
  'sfc-step': [{ input: { Start: true } }, { expect: { Motor: true } }],
  'mixed-task': [{"advance":0.005,"scans":0,"expect":{"A.n":0}},{"advance":0.005,"scans":1,"input":{"go":true},"expect":{"A.n":1}},{"advance":0.01,"scans":1,"expect":{"A.n":2,"A.elapsed":10}},{"advance":0.01,"scans":0,"input":{"go":false}},{"advance":0.01,"scans":1,"input":{"go":true},"expect":{"A.n":3,"A.elapsed":30}}],
  'block-task': [{"advance":0.02,"scans":2,"expect":{"Line.counter.n":2,"Line.seen":0}},{"advance":0.01,"scans":2,"expect":{"Line.counter.n":3,"Line.seen":3}}],
  'access-group': [{"input":{"View[1].n":4},"expect":{"Line.data[1].n":4,"View[2].n":42,"Last.n":42}}],
  'assert': [{"expect":{"count":1,"valid":true}},{"expect":{"count":2,"valid":true}}],
  'omitted-standard': [{"expect":{"n":0,"m":7}}],
  'mutex': [{"expect":{"first":1,"nested":2,"ok":true,"owner":1}}],
  'mutex-shared': [{"expect":{"B.got":false,"B.who":1,"gate.LOCK_COUNT":1}},{"input":{"releaseNow":true},"expect":{"B.got":true,"B.who":2,"gate.OWNER":0}}],
  'semaphore-methods': [{"expect":{"ok":true,"busy":true,"again":false,"token.BUSY":false}}],
  'nested-reference': [{"expect":{"x":42}}],
  'ref-pins': [{"expect":{"x":7,"ok":true,"cleared":true}}],
  'reference-array-result': [{"expect":{"x":0,"y":4}}],
  'rtc': [{"dt":0.01,"input":{"Enabled":false,"Preset":1000},"expect":{"Valid":false,"Stamp":10}},{"dt":0.02,"input":{"Enabled":true},"expect":{"Valid":true,"Stamp":1000}},{"dt":0.035,"input":{"Preset":9000},"expect":{"Valid":true,"Stamp":1035}},{"dt":0.01,"input":{"Enabled":false},"expect":{"Valid":false,"Stamp":75}},{"dt":0.008,"input":{"Enabled":true},"expect":{"Valid":true,"Stamp":9000}}],
  'length-units': [{"expect":{"chars":2,"units":6,"capacity":10}}],
  'program-inout': [{"expect":{"Line.seen":42,"total":42}},{"expect":{"Line.seen":43,"total":43}}],
  'reference-output': [{"expect":{"x":8,"ok":true}}],
  'string-bytes': [{"expect":{"plain":"Aé","wide":"AΩ","utf":"é😀","a[4]":233,"b[0]":169,"c[1]":195,"c[6]":128}}],
  'wide-case': [{"expect":{"a":2,"b":2,"c":2}}],
  'program-field': [{"expect":{"stats.total":1}},{"expect":{"stats.total":2}}],
  'ld-function-outputs': [{"expect":{"x":6,"y":4,"ok":true}}],
  'fbd-function-outputs': [{"expect":{"x":6,"y":4,"ok":true}}],
  'property-accessors': [{"expect":{"result":100}}],
  'wide-subrange': [{"expect":{"n":"9007199254740994","x":"18446744073709551615","ok":true}}],
  'block-accessors': [{"expect":{"measured":100}}],
  'wide-text-store': [{"expect":{"w":"caf","whole":"café","wc":"é"}}],
  'event-task': [{ input: { go: true }, expect: { 'A.n': 1 } }, { expect: { 'A.n': 1 } }, { input: { go: false } }, { input: { go: true }, expect: { 'A.n': 2 } }],
  'config-subrange': [
    { expect: { Speed: 70, Current: 70, 'Feeder.result': 70 } },
    { input: { Speed: 100 }, expect: { Current: 100, 'Feeder.result': 100 } },
    { input: { Current: 0 }, expect: { Speed: 100 } },
    { restart: 'cold', expect: { Current: 70 } },
  ],
  'program-subrange': [{ expect: { 'Mixer.setting': 63, actual: 64 } }, { input: { request: 99 }, expect: { actual: 100 } }],
  'generic-function': [
    { expect: { countOK: true, speedOK: false } },
    { input: { count: 21, speed: 1 }, expect: { countOK: false, speedOK: true } },
  ],
  'generic-derived': [{ expect: { 'recordOut.count': 3, 'rowOut[2]': 5, modeOut: 1, levelOut: 6, active: true } }],
  'generic-ladder': [{ expect: { Mask: 255, Lamp: true } }, { input: { Flag: true }, expect: { Lamp: false } }],
  'parcel-route': [
    { input: { Present: true, Weight: 750 }, expect: { Margin: 50, Forward: true, Reject: false, Passed: 0, Diverted: 0 } },
    { expect: { Passed: 1, Diverted: 0 } },
    { expect: { Passed: 1, Diverted: 0 } },
    { input: { Present: false, Weight: 850 }, expect: { Margin: -50, Forward: false, Reject: false } },
    { expect: { Passed: 1, Diverted: 0 } },
    { input: { Present: true }, expect: { Forward: false, Reject: true, Passed: 1, Diverted: 1 } },
    { expect: { Passed: 1, Diverted: 1 } },
  ],
  'parcel-check': [
    { expect: { HeavyCount: 2, DivertBatch: true } },
    { input: { ExtraGrams: -100 }, expect: { HeavyCount: 1, DivertBatch: false } },
    { input: { ExtraGrams: -99 }, expect: { HeavyCount: 2, DivertBatch: true } },
    { restart: 'cold', expect: { ExtraGrams: 0, HeavyCount: 0, DivertBatch: false } },
    { expect: { HeavyCount: 2, DivertBatch: true } },
  ],
  'program-wiring': [{ input: { go: true }, expect: { lamp: true } }, { input: { go: false }, expect: { lamp: false } }],
  'multiple-resources': [{ expect: { 'P1.n': 1, 'P2.n': 1 } }],
}

export function verifyExample(program, id, aliases, TaskScheduler, steps = traces[id]) {
  if (!steps) throw new Error(`Missing expected values for ${id}`)
  const schedule = steps.some(step => step.advance !== undefined) && new TaskScheduler({
    tasks: program.tasks, tick: program.scan, tickTask: program.scanTask, taskRan: program.taskRan,
  })
  for (const [i, step] of steps.entries()) {
    try {
      for (const [key, value] of Object.entries(step.input ?? {})) program.setInput(aliases.get(key) ?? key, value)
      if (step.restart) {
        program.restart(step.restart)
        if (schedule) schedule.reset()
      } else if (step.advance !== undefined) {
        const { scans, overrun } = schedule.advance(step.advance)
        if (overrun || scans !== step.scans) throw new Error(`expected ${step.scans} scheduled scans, got ${scans} (overrun ${overrun})`)
      } else program.scan(step.dt ?? 0.01)
      for (const [key, want] of Object.entries(step.expect ?? {})) {
        const name = aliases.get(key) ?? key
        const actual = program.get(name) ?? program.watch[name]
        if (actual !== want) throw new Error(`${key} expected ${want}, received ${actual}`)
      }
    } catch (e) {
      throw new Error(`${id} step ${i + 1} failed: ${e.message}`, { cause: e })
    }
  }
  return { evidence: 'values', steps }
}

export function coverage(features, conversionIds) {
  const subjects = [...areas, ['Scalar conversions', conversionIds, 'One representative value per advertised source and destination pair. The examples use the public tag representation.']]
  const byId = new Map(features.map(f => [f.id, f]))
  if (byId.size !== features.length) throw new Error('Duplicate PLC probe id')
  const mapped = new Set(subjects.flatMap(([, ids]) => ids))
  for (const f of features) {
    if (f.intent !== 'supported' && f.intent !== 'permissive') continue
    if (!mapped.has(f.id)) throw new Error(`Missing subject for ${f.id}`)
    if (!f.runtime?.plcopenRoundTrip || !f.runtime.stRoundTrip || !f.runtime.steps.some(s => Object.keys(s.expect ?? {}).length)) {
      throw new Error(`Accepted example ${f.id} needs expected values and both ST and PLCopen round trips`)
    }
  }
  for (const id of Object.keys(traces)) if (byId.get(id)?.runtime?.evidence !== 'values') throw new Error(`Missing value check for ${id}`)
  return {
    edition: 'IEC 61131-3:2025',
    publication: 'https://webstore.iec.ch/en/publication/68533',
    preview: 'https://www.plcopen.org/application/files/6017/5135/9016/info_iec61131-3ed4.0b.pdf',
    scope: 'Selected examples organized by subject using public sources. No full feature table audit or certification.',
    scanSeconds: 0.01,
    executed: features.filter(f => f.runtime).length,
    checkedValues: features.filter(f => f.runtime?.evidence === 'values').length,
    refused: features.filter(f => f.verdict === 'refused').length,
    areas: subjects.map(([subject, ids, limits]) => {
      const examples = ids.map(id => {
        const result = byId.get(id)?.runtime
        if (!result) throw new Error(`${subject} has no running probe for ${id}`)
        return result
      })
      return { subject, ids, checkedValues: examples.filter(e => e.evidence === 'values').length, limits }
    }),
  }
}
