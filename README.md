<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/OIP-LOGO-RGB_HORIZONTAL-INV.svg">
  <source media="(prefers-color-scheme: light)" srcset=".github/OIP-LOGO-RGB_HORIZONTAL.svg">
  <img alt="Open Industry Project" src=".github/OIP-LOGO-RGB_HORIZONTAL.svg" width="500">
</picture>

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Discord](https://img.shields.io/badge/Discord-Join-5865F2?logo=discord&logoColor=white)](https://discord.gg/ACRPr6sBpH)

Open Industry Project is a free, open-source simulator for warehouses and manufacturing lines.
Build a line in 3D, wire its sensors and motors to the built-in PLC, and test your program
in a browser or on the desktop. You can get started without PLC hardware or software.

[autStand](https://autstand.com) and open-source contributors develop Open Industry Project.
Controls engineers at autStand and its partners use it to design and test automation for plants
and warehouses.

[![The editor running the demo palletizing line: the scene tree, the 3D view with conveyors, a robot palletizer and an AGV, the Inspector on the robot, and the live ladder program in the PLC panel](.github/readme-hero.jpg)](https://www.openindustryproject.org/app/?scene=demo)

[Open the palletizing demo](https://www.openindustryproject.org/app/?scene=demo) to see the
robot load a pallet, or [build your first line](https://www.openindustryproject.org/app/?tour=1)
with the guided tutorial.

To connect an external PLC, use the desktop app. Check the
[connection guide](https://www.openindustryproject.org/guides/) for your protocol and build.

- Windows: signed [installer](https://downloads.openindustryproject.org/desktop/Open-Industry-Project-Setup.exe)
- Linux: [.deb](https://downloads.openindustryproject.org/desktop/open-industry-project_amd64.deb) (Ubuntu, Debian)
  or [AppImage](https://downloads.openindustryproject.org/desktop/Open-Industry-Project.AppImage) (needs libfuse2)

These downloads are the last release before the desktop app moved to Rust.
[Build from source](#running-locally) to run the current one.

## Project Status

OIP ships continuously from `main` with date-based build identities (`YYYY.M.D`) and independent format
and SDK compatibility levels. See [versioning and migrations](docs/versioning.md).

**Back up important projects before updating.** A new build can change how projects load,
how custom parts run and how the PLC interprets a program.

- **Projects and scenes.** The editor upgrades older projects, `.oip` files and shared rooms
  when it can. Some versions may require manual changes.
- **Custom parts ([OIP Script](docs/part-authoring-guide.md#oip-script) and the [part SDK](packages/part-sdk/)).**
  OIP Script, the JavaScript behavior API and the manifest format can change, and a custom part
  may need edits to keep working.
- **The PLC engine.** Fixes to parsing, execution or export can change a program's behavior.
  Rerun your [project tests](docs/project-tests.md) after an update.

If you find a regression, please [open an issue](https://github.com/Open-Industry-Project/Open-Industry-Project/issues)
or tell us on [Discord](https://discord.gg/ACRPr6sBpH).

## Features

- Conveyors, sensors, diverters, robots, AGVs and more, with snapping between parts
- Built-in PLC with a subset of IEC 61131-3 Structured Text, Ladder Diagram,
  [Sequential Function Chart and Function Block Diagram](docs/plc-diagrams.md)
- Program import/export with ST and PLCopen XML, including editable diagrams. See [language coverage and limits](docs/st-conformance.md)
- [Native desktop connections](docs/native-services.md) for Modbus TCP (client and server),
  S7 PUT/GET and SLMP. The native build in this repository lacks the OPC UA, EtherNet/IP and
  ADS services described for other desktop builds.
- MQTT publishing and writes from a dashboard or HMI. A browser needs a broker with WebSocket support.
- Custom parts in [OIP Script](docs/part-authoring-guide.md#oip-script) or JavaScript via the
  [part SDK](packages/part-sdk/), or from your own model (.glb, STEP or USD)
- Breakpoints, recordings and [project tests](docs/project-tests.md) for a line's control logic
- Walk the line in first person, or in VR
- Live collaboration, and view-only links
- Tools for an AI agent over MCP (desktop app) and [headless CLIs](docs/cli.md) for scripted checks and tests

## How the simulation works

The [simulation engine](docs/unified-engine.md) runs locally as WebAssembly in the browser
and as native Rust in the desktop app. The machines, cargo and PLC scans share one simulation clock.
Pause when a carton blocks a sensor, then step through the PLC response and the resulting
motion. The [3D view](docs/renderer-parity.md) renders independently of the simulation step.

You can run the same project tests [from the command line](docs/cli.md) without a display.
The editor and test runner choose the [physics](docs/unified-engine.md#project-physics)
automatically, from guided motion on supported conveyor lines to general contacts for
stacking, gripping and other interactions.

## Running Locally

Use Node 24 or newer. The repository includes the compiled WebAssembly modules, so you
can run the editor, test a project or write a part without installing Rust.

```sh
npm ci
npm run dev     # landing page at /, editor at /app/
npm test        # unit tests, in a second terminal
npm run test-project -- examples/projects/start-stop-motor
```

For [Rust changes](CONTRIBUTING.md#rebuilding-the-engine), use `npm run build-engine` for
simulation and PLC compilation and `npm run build-renderer` for the viewport.
On Windows, Linux and macOS, `npm run native` builds and launches the
[desktop app](docs/native-desktop.md) (`apps/native/`, Rust + CEF with native simulation and viewport).

See [CONTRIBUTING.md](CONTRIBUTING.md) for the checks to run before opening a PR and the
conventions used in the code. [docs/technical-overview.md](docs/technical-overview.md) covers the
scene format, physics, parts and command-line tools, and [docs/](docs/README.md) indexes the rest
of the design notes.

## Help Wanted

Contributions are welcome! Check the [open issues](https://github.com/Open-Industry-Project/Open-Industry-Project/issues) for tasks to pick up, or help with any of the following:

- Additional equipment and device models
- Testing with PLCs and hardware
- Documentation and tutorials
- PLC instruction coverage

Join us on [Discord](https://discord.gg/ACRPr6sBpH) to discuss ideas or ask questions.

## License

This project is licensed under the [MIT License](LICENSE). Third-party assets and libraries
are credited in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Product names are trademarks of their owners, named here only to identify them; see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md#trademarks). The Open Industry Project is not affiliated with
or endorsed by them.
