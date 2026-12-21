# @oip/test-project

Run [Open Industry Project](https://www.openindustryproject.org/) tests in CI with Node.js 22 or later.
The standalone JavaScript file steps physics and PLC logic in simulated time and checks tags and
physical outcomes. It includes the simulation engine and its dependencies.

```
node oip-test-project.mjs <project-folder> [--only <test>] [--module <file.wasm> [--manifest <file.json>]] [--json] [--junit <file.xml>]
```

- Pass a project folder saved from the app. The runner checks tests listed in `project.json` and
  additional `tests/*.test.json` files. See the [test format](https://github.com/Open-Industry-Project/Open-Industry-Project/blob/main/docs/project-tests.md).
- The runner and Play share an [automatic physics plan](https://github.com/Open-Industry-Project/Open-Industry-Project/blob/main/docs/guided-physics.md).
  A project can include both standard machinery and custom parts.
- `--module` runs a [controller module](https://github.com/Open-Industry-Project/Open-Industry-Project/blob/main/docs/controller-module.md)
  in place of the project's own program: a program another compiler built for WebAssembly, with its manifest beside it
  (`program.wasm`, `program.json`) or named by `--manifest`. The project folder is not changed.
- `--junit` writes the results as JUnit XML, which most CI systems show as test results.
- `--json` prints every test's checks, what happened to the cargo, and how long each part of the run took.

| exit | meaning |
|---|---|
| 0 | Every check passed or the project contained no tests. |
| 1 | A check failed. |
| 2 | Invalid arguments, missing folder or no test matched `--only`. |
| 3 | The project, module or a test could not run. This takes precedence over a failed check. |

Part code in the project runs sandboxed, as it does in the app.

## Building it

From the repository root, run `npm run build-test-project` with Node.js 24 or later. The build
writes `dist/oip-test-project.mjs` and the bundled dependencies' license texts in
`dist/THIRD_PARTY_LICENSES.txt` under this package.
