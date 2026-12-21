# The part sandbox

Treat part code as untrusted input. In a shared room, every participant receives the
part definitions. OIP Script and JavaScript have different execution paths.
[JavaScript callbacks](custom-part-capability-surface.md) run in SES Compartments
when lockdown succeeds. See [Rooms](#rooms) for what happens if it fails.

OIP Script is parsed by the Rust compiler. Names in a `drawing` or `controller`
declaration select from a fixed list of SDK operations. A project supplies parameters
and rig data. It cannot supply a module path or a function through these declarations.
The Rust mesh builder limits drawing work and validates each placement. Only the
compiler can register a drawing for direct execution. The host reads its result
into fresh arrays before reusing the engine buffers.

## The layers

| Layer | Where | What it stops |
|---|---|---|
| **No sandbox, no room** | `src/editor/main.tsx` `openWithoutSandbox`, `bootRoom`; `NO_SANDBOX` in `src/sim/worker.ts` and `projectTests.worker.ts` | A room's code running anywhere the sandbox could not start. |
| **Node CLI** | `partSandbox.ts` `unconfinedRefusal`, `compilePartScript` and `scripts/lib/cliLockdown.mjs` | Running JavaScript part code in a Node process without lockdown. |
| **SES lockdown** | `src/core/realmLockdown.ts`, called by `src/core/lockdownBoot.ts` at startup on the page and in the script worker | Changes to shared intrinsics and access to the host's function constructor through a callback. |
| **Compartment** | `src/core/parts/partScript.ts` `compileSandboxed` | Part code seeing anything but the language's own globals: no `window`, storage, network, DOM, workers or app objects. |
| **The boundary** | `resolvePartParams`, `src/core/hostCopy.ts`, the `ctx` setters in `src/sim/embeddedBehavior.ts` | A part corrupting host data it is handed, or handing back data that changes after it was checked. |
| **Determinism scan, shims and loop budget** | `src/core/determinism.ts`, `partScript.ts`, `src/core/loopGuard.ts` | Use of the system clock or unseeded randomness, and loops that exceed the budget. These checks support reproducibility and responsiveness. |
| **Desktop host process** | `apps/native/src/project_files/` and `apps/native/src/services/` | Access outside granted folders and connections without the required [endpoint consent](native-services.md). |

## How part code is compiled

The editor and script worker use `compilePartScript` (`partScript.ts`). A source beginning with `oip` after whitespace
and line comments goes to the bounded [Rust compiler](../engine/script/src/lib.rs). The [linked world](native-world.md#ownership)
calls this compiler directly for OIP sources outside the installed catalog. The resulting component
can read inputs, update its fields and write declared outputs. A script can bind up to 64 physical components alongside logic.
The compiler accepts typed literal options and checks parameter and port references.
The host checks rig targets and runs the same instructions as SDK declarations.
A local feedback connection reads only the placement's previous outputs. A geometry block emits up to 64 named rig
links. The rig resolver expands at most 256 copies per repeated link. Geometry can read numeric
parameters and has no access to simulation state. Only compiler-created definitions have an
instruction table. A script cannot supply one in a package. An invalid `behavior.oips` file fails validation
without entering the JavaScript compiler.

For JavaScript, when the realm is locked down
(`partSandboxActive()`, `src/core/parts/partSandbox.ts`), the source compiles inside a fresh `Compartment` per distinct source, wrapped as:

```js
(function (Array, Object, Number, ..., parseInt) {      // BOUND_GLOBALS: read once, as locals
  return function (definePart, Math, Date, ..., __oipLoop) {   // SHIMS + the loop guard (loopGuard.ts LOOP_GUARD), hardened
    "use strict"; <part source, loop-instrumented>
  }
})
```

Binding common globals as parameters avoids a scope proxy lookup on every access.
The browser can fall back to `new Function` if lockdown fails or a developer disables it
on the dev server. The script worker still attempts lockdown. In Node, only the
`unit-unlocked` test project permits the fallback (`src/core/unlocked.testSetup.ts`).
A CLI that builds JavaScript parts calls `lockDownForParts(vite)`
(`scripts/lib/cliLockdown.mjs`) after creating the Vite server.

## The lockdown options

[`LOCKDOWN_OPTIONS`](../src/core/realmLockdown.ts) configures the host realm.

- `evalTaming: 'unsafe-eval'`. The app's own realm keeps native `eval` and `new Function`. Compartments always use
  the safe evaluator. The default slows every global lookup in such code and rejects `import(` in evaluated text,
  which Playwright's `page.evaluate` uses.
- `localeTaming: 'unsafe'`. Native `localeCompare` and `toLocaleString`. The default re-sorts lists (`Zebra` before
  `apple`), drops number grouping, and ignores date options across the UI.
- `errorTaming: 'unsafe'`. Stack traces stay readable for diagnostics and the crash boundary.

- `consoleTaming: 'unsafe'`. The native `console` is left as it is, not wrapped by SES.
- `stackFiltering: 'verbose'`. Stack traces keep every frame instead of SES's filtered, concise form.
- `overrideTaming: 'moderate'`. SES's own default, stated explicitly: the common override-mistake properties on
  frozen prototypes stay assignable on instances. Anything else still throws, hence the rule below.

## Living in a frozen realm

These apply to every module, because the whole page and the sim worker run locked down:

- **Never assign a property that an intrinsic prototype also has.** For example, `map.get = ...` on a `Map`
  instance throws (the "override mistake"). Use `Object.defineProperty` instead.
- **Never fill a `new Array(n)` hole by hole in a hot loop.** Writing into holes is ~25x slower once
  `Array.prototype` is frozen. Use `.fill(...)` first, or `push`.
- **Fake timers cannot run locked down.** sinon assigns `now` on a subclass of the frozen `Date`. Specs that fake
  timers run in the `unit-unlocked` project automatically (`vite.config.ts`), as do specs marked
  `@unlocked-realm`.
- If lockdown fails, a browser can still run local projects without SES. It refuses
  shared rooms. A CLI refuses to compile JavaScript part code without lockdown.

## What part code is handed, and what comes back

The host must copy mutable inputs and outputs across the JavaScript boundary.
Check the following whenever the SDK gains a capability.

- **No engine objects** (the physics engine, renderer, store, sim world or PLC) are reachable from `ctx`, the
  geometry builder, or `definePart`. Their functions do lead back to the host's `Function`, which is exactly what
  lockdown disarms.
- **Params in** are copies (`resolvePartParams` `ownCopy`). Without the copy, `numberList` rows and schema defaults
  would be the store's and the manifest's own arrays, and the store only freezes in dev.
- **Values out** are read once and validated as locals (`readVec3`, `finiteOrUndef` in `embeddedBehavior.ts`).
  Checking a field and then reading it again would let a getter pass the check and hand NaN to physics.
- **Results kept** are host copies (`hostCopy`) for JavaScript `geometry()` on the render, collision and catalog path,
  and a definition's `snap`, `unit` and `lamps`.

The simulation worker calls `stepDirect` with a typed input object. Only host code can access that object.
The host replaces the tag table when values change so edge detection can compare it with the previous table.
It reads the returned commands synchronously and copies any reusable buffers it needs after the next tick.

The installed SES version is pinned in [package.json](../package.json). When updating
it, review the [upstream advisories](https://github.com/endojs/endo/security/advisories)
and run the [sandbox tests](#gates).

## What it does not stop

- **Memory exhaustion and hangs.** The loop budget cannot interrupt deep recursion
  or a single expensive operation. The simulation worker has a watchdog, but a
  JavaScript `geometry()` callback on the page can still freeze or crash the tab.
  [Submission checks](part-libraries.md#trust) cover a sample of settings.
- **Timing side channels.** The shims block direct access to `Date` and `performance`.
- **Bugs in SES.** Desktop folder and endpoint checks remain necessary even with lockdown.

## Hangs in the simulation

[The editor](../src/sim/client.ts) monitors the simulation worker while it
runs JavaScript callbacks. A running worker sends frames. A paused worker
increments a shared counter or sends an `alive` message once a second if shared
memory is unavailable. A blocked callback stops these progress signals.

If there is no progress for 10 seconds, the editor ends the worker and reports
the stalled run. It allows 30 seconds for the first frame to accommodate world
construction and WebAssembly compilation. Hidden tabs reset the timeout because
the browser may throttle their timers. The next **Play** starts a fresh worker.

With shared memory, `setPartCallBeacon` in
[partScript.ts](../src/core/parts/partScript.ts) records the package name on entry
to the outermost script call and clears it on return. The page reads this value
before ending the worker. Without shared memory, the watchdog can stop a hung
worker but cannot identify the part. See `e2e/verify-sim-hang.mjs`.

## Rooms

The editor checks `partSandboxActive()` before reading a room. If lockdown fails,
the editor explains why it opened in solo mode and disables sharing. The local copy
of a shared project opens read-only to prevent the room from overwriting local edits.
A worker that cannot match the page's lockdown refuses the run.

[`packageFromMap`](../src/collab/schema.ts) validates shared parts using the stored
project rules. It skips invalid parts and parts whose assets have yet to arrive.
[`roomUnread.ts`](../src/editor/project/roomUnread.ts) keeps the owner's existing
definition in that case and defers saving if a required definition is missing.

If a part freezes the page, close the tab. The owner can use a
[room snapshot](../server/DEPLOY.md) to recover the project.

## Gates

- `src/editor/partSandbox.test.ts`: escapes blocked, no host globals, intrinsics frozen, determinism and the loop
  budget intact, every built-in part still builds.
- `src/core/parts/partSandboxNode.test.ts`: Node refuses unsandboxed part code, and a part that writes a file
  through Node's `fs` is stopped when `check-part` runs it.
- `src/editor/roomParts.test.ts`: what a room hands over as a part, and what is written back of it.
- `e2e/verify-collab-code-trust.mjs`: checks isolation of shared JavaScript parts and refusal to join without lockdown.
- `cargo test -p oip-native` and `apps/native/services.test.mjs`.
- Every e2e gate runs the app locked down, since the app locks itself down at boot.
