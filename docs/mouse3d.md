# 3D mouse

A 3D mouse moves the viewport camera and runs commands from its buttons.

Code:
- `src/core/mouse3d.ts`: HID report parsing, calibration, settings, diagnostics formatting
- `src/editor/mouse3d/`: device manager, Gamepad API source, lazy watcher, stored preferences, button tracking, saved views, wheel guard
- `src/render/wgpu/mouse3d.ts` and `src/render/wgpu/navigation.ts`: 6-DoF camera navigation, gesture pivot selection, freelook integration, stale-input timeout
- `apps/native/src/chromium/mouse3d.rs`, `hooks.rs`, `bridge.rs`: Windows desktop Raw Input capture and CEF IPC bridge
- `src/editor/commands.ts`: `view.focus` and `mouse3d.*` commands

## Device support

Three transports feed the same pipeline (`toMotion` with the stored settings, the viewport navigation, the button tracker, and the focus gate). Supported devices are vendor `0x256f` and older units with vendor `0x046d` and product `0xc600..0xc6ff`. Both vendor IDs also cover receivers, keyboards, and standard mice, so device adoption checks for the HID multi-axis controller usage (usage page `0x01`, usage `0x08`) whenever HID usage metadata is available.

| Path | Needs | Covers |
|---|---|---|
| Native desktop (Windows Raw Input) | Windows desktop app; automatic with no permission prompt | all axes and every button |
| WebHID ("full") | Chrome or Edge, and a one-time permission click | all axes and every button |
| Gamepad API ("basic") | no permission; Chromium lists the device once the cap moves | all axes and the 31 buttons of report 3 |

### Windows desktop Raw Input

The Linux and macOS desktop apps do not read a 3D mouse through the host.

The desktop shell uses windowless CEF rendering, which has no WebHID chooser dialog. Instead, `apps/native/src/chromium/mouse3d.rs` registers for Win32 Raw Input multi-axis controllers (`0x01:0x08`) with `RIDEV_DEVNOTIFY` on the main editor window. It omits `RIDEV_INPUTSINK`, so reports arrive only while the window is focused.

- Existing devices are enumerated at startup and on page reload via `GetRawInputDeviceList`. Hot-plug arrival and removal come from `WM_INPUT_DEVICE_CHANGE`.
- Product names are queried with `CreateFileW` using zero read/write access and `FILE_SHARE_READ | FILE_SHARE_WRITE`, followed by `HidD_GetProductString`, so the handle never conflicts with vendor drivers or background services.
- `WM_INPUT` splits each `RAWHID` packet into `(reportId, payload)` slices, coalesces pending motion reports (`1` and `2`) per device and report ID inside a bounded queue while keeping button and hot-plug events lossless, and forwards them over CEF binary IPC (`oip-mouse3d`) to `window.__oipNative.mouse3d`.
- When `window.__oipNative.mouse3d` is present, the editor skips WebHID and the Gamepad API so a device never drives the camera twice.

### Browser WebHID and Gamepad API

In browsers without native Raw Input, `src/editor/mouse3d/lazyStart.ts` watches WebHID and Gamepad events without loading the device module until a 3D mouse connects or the test hook fires.

Through the Gamepad API, Chromium on Windows names a device `SpaceMouse Enterprise (Vendor: 256f Product: c633)` with six axes divided by 350 and gamepad button `i` as button code `i + 1`. Buttons carried only in report 28 (V1–V3, keys 11 and 12, Enter, Delete, Tab, and Space) are unavailable on the basic path. `src/editor/mouse3d/gamepad.ts` polls `navigator.getGamepads()` once per animation frame only while a 3D mouse is listed and re-sends non-zero axes each frame so a held cap does not time out. A gamepad matching an adopted WebHID device by vendor and product ID is ignored.

WebHID permission requires a user click: Settings > Input devices > 3D mouse > Connect (or "Allow full access" while on the basic path), or the `mouse3d.connect` command. A previously granted device opens automatically on the next load. The first time the basic path detects a 3D mouse in a browser with WebHID and no granted device, a notice offers full access. Dismissing or accepting the notice is stored per browser (`oip-web/mouse3d-full-access-asked`). Settings lists only the buttons the active transport can report.

## The mouse wheel while the 3D mouse moves

While the 3D mouse moves the view, `src/editor/mouse3d/wheelGuard.ts` swallows window wheel events in the capture phase for 150 ms after the last non-zero motion sent to the viewport. Only motion past the deadzone counts (after axis locks and dominant-axis filtering), so resting a hand on the cap leaves the mouse wheel working.

A system driver that maps a device button to a keyboard key delivers that key as an ordinary key press. No default assignment binds Esc, Alt, Shift, or Ctrl.

## Vendor boundary

The app reads standard OS and browser HID reports directly and uses no vendor SDK, driver, or library. Nothing from a vendor's software is used, and no behaviour is fitted to one. Report layouts and button codes come from the HID reports read from hardware.

## Reports

`parseReport` in `src/core/mouse3d.ts` folds each HID input report (report ID separated from payload bytes) into a `Mouse3dState`:

| Report | Content |
|---|---|
| 1 | six `int16` LE axes `x y z rx ry rz` (12 bytes); a 6-byte report 1 carries `x y z` only |
| 2 | `rx ry rz` as three `int16` LE values (second half of a split report device) |
| 3 | 31-bit button mask where bit `n` is button code `n + 1`; ignored once report 28 is seen |
| 28 | up to six held button codes as `int16` LE; all zero means released |

Other report IDs and truncated reports leave state unchanged.

## Calibration, modes, and settings

`toMotion` converts raw axes into camera-axis motion in `[-1, 1]`. Full scale is 350 counts (clamped). A deadzone is cut off and rescaled, then a response curve (35% linear, 65% power 1.6) keeps small deflections fine. `RAW_TO_CAMERA` maps raw axes to camera axes as `tx = +x`, `ty = -z`, `tz = -y`, `rx = +rx`, `ry = -rz`, `rz = -ry` (roll `rz` is unused by the camera).

The default `object` mode negates every axis relative to `camera` mode so the scene follows the cap. Settings are stored per browser (`oip-web/mouse3d`, never inside a project): mode, speed, translation speed, rotation speed, per-axis invert, lock rotation, lock movement, dominant axis only, deadzone, and button assignments.

## Camera contract

Each frame `Navigation.tick` calls `applyMouse3d` (`src/render/wgpu/mouse3d.ts`) before checking for active mouse-flight gestures.

- Rotation turns about a pivot chosen once when motion starts (transitioning from zero to non-zero) and kept until motion returns to zero: the hit surface under the pointer when over the viewport (`Queries.cast`), else the visible selection center, else the visible scene center, else the orbit target.
- The 3D mouse keeps its own gesture pivot (`Mouse3dNavState.pivot`) and translates the camera and target together so the pivot stays fixed on screen.
- Slide pans the camera and target together along camera right and up. Push and pull scale orbit distance by `exp(-1.5 * tz * dt)`, zooming both perspective and orthographic views.
- Pilot mode, mouse freelook pan, and VR presentation block 3D mouse motion. Active freelook flight uses the 3D mouse to fly and turn in place instead of orbiting.
- Reports older than 250 ms read as zero so an unplugged or silent device never leaves the camera drifting. Motion and buttons act only while the page is visible and focused; losing focus clears motion and held buttons.
- Active 3D mouse motion holds off camera pose persistence (`settle`) until the gesture stops.

## Buttons

Button names map to command IDs in Settings. `BUTTON_CODES` (`src/core/mouse3d.ts`) maps known codes; unknown codes are named `code<N>`. Defaults:

| Button | Command |
|---|---|
| Fit | `view.focus` |
| Top, Front, Right | `view.top`, `view.front`, `view.right` |
| ISO1 | `view.resetCamera` |
| Rotation lock | `mouse3d.toggleRotationLock` |
| Menu | `mouse3d.settings` |
| V1, V2, V3 | `mouse3d.view1` .. `mouse3d.view3` |

Normal commands run on button press. Saved-view buttons act on release: holding 800 ms or more saves the camera's resting pose into the slot, and a shorter press restores it. Saved views are stored per scene and per browser (`oip-web/mouse3d-views`).

## Diagnostics and new models

Settings > Input devices includes a folded Diagnostics section. When open, it listens at most once per animation frame and shows the device name, hex vendor and product IDs, transport (`Native HID`, `WebHID`, or `Gamepad API`), six raw axes, held button codes and names, and last report ID. Copy writes a plain-text summary containing IDs, transport, seen button codes, and axis min/max ranges.

To add a model, add a row to `MOUSE3D_MODELS` in `src/core/mouse3d.ts` and a test in `src/core/mouse3d.test.ts` using only values observed directly from hardware reports.

## Testing

- Unit tests: `src/core/mouse3d.test.ts`, `src/render/wgpu/mouse3d.test.ts`, `src/editor/mouse3d/mouse3d.test.ts`.
- Rust native bridge tests: `cargo test --manifest-path apps/native/Cargo.toml -p oip-native mouse3d`.
- Browser verification: `node e2e/verify-mouse3d.mjs` feeds synthetic HID reports via `window.__oip.mouse3d.feedReport(reportId, bytes)` (available on dev server or `?hook`) and a synthetic gamepad to check camera directions, wheel guard, stale cutoff, buttons, saved views, Settings UI, Diagnostics, and lazy loading.
