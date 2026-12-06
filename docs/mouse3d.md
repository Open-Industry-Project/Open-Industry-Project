# 3D mouse

A 3D mouse moves the viewport camera and runs commands from its buttons. Code: `src/core/mouse3d.ts`
(parsing, calibration, settings), `src/editor/mouse3d/` (the device, the gamepad source, stored settings, buttons,
saved views),
`src/render/viewport/mouse3dNav.ts` (the camera), and the `mouse3d.*` commands in `src/editor/commands.ts`.

## Device support

Two paths read the device and feed the same pipeline (`toMotion` with the stored settings, the view, the button
actions, the focus gate). Devices are those with vendor `0x256f` and the older units with vendor `0x046d` and product
`0xc600..0xc6ff`. Both vendor ids also make receivers, keyboards and ordinary mice, so the chooser is asked for the
multi-axis controller usage (usage page `0x01`, usage `0x08`) on both, and a device from `getDevices()` or a `connect`
event is adopted only with a collection of that usage, when the browser lists collections.

| Path | Needs | Covers |
|---|---|---|
| WebHID ("full") | Chrome, Edge or the desktop app, and a one-time permission | all axes and every button |
| Gamepad API ("basic") | no permission; Chrome lists the device once the cap first moves | all axes, and the 31 buttons of report 3 |

Through the Gamepad API Chrome on Windows names the device `SpaceMouse Enterprise (Vendor: 256f Product: c633)`
(Firefox writes `256f-c633-...`, but Firefox on Windows does not list a SpaceMouse Enterprise at all, so Firefox has
no path there), with mapping `""`, six axes in raw order already divided by 350, and gamepad button
i as button code i + 1. V1-V3, keys 11 and 12, Enter, Delete, Tab and Space come only in report 28, so the basic path
lacks them. `parseGamepadId`, `gamepadToRaw` and `gamepadButtonsToCodes` (core) turn a pad into the same raw axes and
held codes a report gives. `src/editor/mouse3d/gamepad.ts` polls `navigator.getGamepads()` once per animation frame
only while a 3D mouse is listed; with none there is no frame loop. A cap held still reads the same axes every frame,
so the view is told again on each frame while any axis is off zero, or its stale cut would stop it. A gamepad whose
vendor and product match an adopted WebHID device is ignored, so the device never moves the view twice.

The WebHID permission needs a click: Settings > Input devices > 3D mouse > Connect (or "Allow full access" while the
basic path is connected), or the `mouse3d.connect` command, opens the browser's chooser. A device the site was
allowed once opens by itself at the next boot. The first time the basic path finds a mouse in a browser with WebHID
and no device allowed, a notice offers full access; its Allow runs `mouse3d.connect` inside the click. Dismissing
it (✕ or Allow) is remembered per browser (`oip-web/mouse3d-full-access-asked`), so it never asks again. Settings
reads "<name>: connected with all buttons." on the full path and "<name>: working. Some buttons need full access." on
the basic one, and lists only the buttons the basic path can report. With neither API (Safari) it says the browser
can't use a 3D mouse.

## The mouse wheel while the 3D mouse moves

While the 3D mouse moves the view, the mouse wheel is ignored app-wide (`src/editor/mouse3d/wheelGuard.ts`): one
capture-phase listener on the window cancels and stops every wheel event within 150 ms of the last motion the view
was given. Only motion past the deadzone counts (the `toMotion` result, after locks and dominant axis), so a hand
resting on the cap leaves the wheel working. This is a rule about the app's own inputs: the view takes one zoom
input at a time. It detects no driver.

A driver that maps a button to a key types that key, which reaches the app as an ordinary key press. No default
assignment uses Esc, Alt, Shift or Ctrl. Settings > Input devices says to set such a button to None, or to change it
in the driver's own settings.

## Vendor boundary

The app speaks raw HID to the device and needs no vendor SDK, driver or library. Nothing from the vendor's software
is used, and no behaviour is fitted to it. Report layouts and button codes were read from the device itself.

## Reports

`parseReport` folds each WebHID input report (report id separate from the bytes) into a state:

| Report | Content |
|---|---|
| 1 | six int16 LE axes x y z rx ry rz (12 bytes). A 6-byte report 1 carries x y z only. |
| 2 | rx ry rz as three int16 LE, the second half of a split device |
| 3 | a 31-bit button mask, bit n is button n+1. Ignored once a report 28 has been seen. |
| 28 | up to six held button codes, int16 LE. All zero means released. |

Other ids and short reports leave the state unchanged.

## Calibration, modes and settings

`toMotion` turns the raw axes into a motion in [-1, 1] per camera axis. Full scale is 350 counts (clamped, since some
units reach 1400). A deadzone is cut off and rescaled, then a response curve (35% linear, 65% power 1.6) keeps small
pushes fine. `RAW_TO_CAMERA` maps raw axes to camera axes with the signs measured on the device:
tx = +x, ty = -z, tz = -y, rx = +rx, ry = -rz, rz = -ry (rz, roll, is not used by the camera).

The default mode `object` negates every axis against `camera` mode, so the scene follows the cap: twist the cap and
the scene turns with it, push it away and the scene moves away (the camera dollies out). Settings, stored per browser
(`oip-web/mouse3d`, never in a document): mode, speed, translation and rotation speed, per-axis invert, lock
rotation, lock movement, dominant axis only, deadzone, and the button assignments.

## Camera contract

Each frame `applyMouse3d` moves the camera by the latest motion, after the focus ease and before OrbitControls'
update. Rotation turns the camera about a pivot chosen once, when the gesture starts (motion going from zero to
non-zero), and kept until the motion returns to zero: the surface under the last known pointer position when the
pointer is over the viewport and hits something drawn, else the selection's centre, else the centre of all the parts.
The 3D mouse keeps the pivot to itself (never `nav.orbitPivot`), and the turn adds the same translation as a mouse
orbit drag (`shiftToPivot`), so the pivot stays put on screen. With no parts, or a centre off screen, there is no
pivot and the turn is about the orbit target. Flying turns about the camera. Slide pans the camera and target
together. Push and pull dolly toward the target (the distance scales by `exp(-1.5 * tz * dt)`). A pilot session, a
freelook pan or an XR session blocks it, and freelook flies instead of orbiting.

A report older than 250 ms reads as zero, so an unplugged or silent device never leaves the camera running. Motion
and buttons act only while the page is visible and focused; losing the focus clears the motion and held buttons.
A gesture ends the camera's remembered-pose write the way any camera move does (`trackCameraSettle`).

## Buttons

A button name maps to a command id in Settings. `BUTTON_CODES` (core) lists the codes read from a SpaceMouse Enterprise
(256f:c633); a code it lacks is named `code<N>`. The defaults:

| Button | Command |
|---|---|
| Fit | `view.focus` |
| Top, Front, Right | `view.top`, `view.front`, `view.right` |
| ISO1 | `view.resetCamera` |
| Rotation lock | `mouse3d.toggleRotationLock` |
| Menu | `mouse3d.settings` (opens Settings at the 3D mouse section) |
| V1, V2, V3 | `mouse3d.view1` .. `view3` |

A command runs as its button goes down. A saved-view button acts on release: held 800 ms or more it saves the camera's
resting pose into the slot, shorter it restores it. Saved views are per scene and per browser
(`oip-web/mouse3d-views`), not part of the document.

## Desktop permission

Electron shows no device chooser. `apps/desktop/hidPermission.cjs` answers `select-hid-device` itself with the first 3D
mouse in the list, only for the app's own pages, and grants the device permission to the same pages so `getDevices()`
returns the mouse at boot. No other HID device is offered. Electron's documentation says a device the
`setDevicePermissionHandler` grants is returned by `getDevices()` with no `requestDevice` first, so the desktop app
should open the mouse at boot with no click; this is not yet checked on a device. Chromium refuses `requestDevice`
without a user gesture, so the app never calls it at boot. If `getDevices()` proves empty there, the basic path still
moves the view and the notice offers the one click.

## Diagnostics and new models

Settings > Input devices has a folded Diagnostics section. Open, it shows the connected device's name, vendor and
product id in hex, the connection (WebHID or the Gamepad API), the six raw axes as the device reports them, the held
button codes with their names (`code<N>` for one the table lacks) and the last report id. It listens only while open,
and updates at most once per animation frame. Copy puts one plain-text summary on the clipboard: the ids, the
connection, the button codes seen and the axis ranges seen since the section opened.

An owner of another model opens Diagnostics, presses every button and pushes every axis to its end, clicks Copy and
pastes the summary into an issue. A new model is then a row in `MOUSE3D_MODELS` (`core/mouse3d.ts`: vendor id, product
id, name) and a test for that row in `core/mouse3d.test.ts`. Add only what a report or a device in hand shows: no
codes taken from a vendor's driver, SDK or header.

## Test hook and gate

`window.__oip.mouse3d.feedReport(reportId, bytes)` (dev server or `?hook`) feeds a raw report through the same path
as a device, so no hardware is needed. The page must be visible and focused. `e2e/verify-mouse3d.mjs` (in
`npm run gates`) holds the directions in object mode, the distance kept by a twist, slide moving the target with the
camera, a wheel ignored while the cap moves and working with a hand resting inside the deadzone, the stale cut, the
top button, saving and restoring a view, and Settings opening from the menu button. A stand-in gamepad
(`navigator.getGamepads` replaced before the app loads, listed by a `gamepadconnected` event) checks
the basic path: a held twist keeps turning, the notice and its remembered dismissal, the Settings status and its
key hint, and a pad button running its command. On a fresh page a pad from another vendor loads nothing, and a 3D
mouse pad loads the device code, which then reads it.
Unit tests: `src/core/mouse3d.test.ts`, `src/render/viewport/mouse3dNav.test.ts`,
`src/editor/mouse3d/mouse3d.test.ts`, `apps/desktop/hidPermission.test.cjs`.
