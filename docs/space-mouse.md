# 3D mouse (SpaceMouse)

A 3Dconnexion 3D mouse moves the viewport camera and runs commands from its buttons. Code: `src/core/spaceMouse.ts`
(parsing, calibration, settings), `src/editor/spaceMouse/` (the device, the gamepad source, stored settings, buttons,
saved views),
`src/render/viewport/spaceMouseNav.ts` (the camera), and the `spaceMouse.*` commands in `src/editor/commands.ts`.

## Device support

Two paths read the device and feed the same pipeline (`toMotion` with the stored settings, the view, the button
actions, the focus gate). Devices are 3Dconnexion (vendor `0x256f`) and the older Logitech-era units (`0x046d`,
product `0xc600..0xc6ff`, asked for by the multi-axis controller usage so ordinary mice are never offered).

| Path | Needs | Covers |
|---|---|---|
| WebHID ("full") | Chrome, Edge or the desktop app, and a one-time permission | all axes and every button |
| Gamepad API ("basic") | no permission; Chrome lists the device once the cap first moves | all axes, and the 31 buttons of report 3 |

Through the Gamepad API Chrome on Windows names the device `SpaceMouse Enterprise (Vendor: 256f Product: c633)`
(Firefox writes `256f-c633-...`, but Firefox on Windows does not list a SpaceMouse Enterprise at all, so Firefox has
no path there), with mapping `""`, six axes in raw order already divided by 350, and gamepad button
i as button code i + 1. V1-V3, keys 11 and 12, Enter, Delete, Tab and Space come only in report 28, so the basic path
lacks them. `parseGamepadId`, `gamepadToRaw` and `gamepadButtonsToCodes` (core) turn a pad into the same raw axes and
held codes a report gives. `src/editor/spaceMouse/gamepad.ts` polls `navigator.getGamepads()` once per animation frame
only while a 3D mouse is listed; with none there is no frame loop. A cap held still reads the same axes every frame,
so the view is told again on each frame while any axis is off zero, or its stale cut would stop it. A gamepad whose
vendor and product match an adopted WebHID device is ignored, so the device never moves the view twice.

The WebHID permission needs a click: Settings > Input devices > 3D mouse > Connect (or "Allow full access" while the
basic path is connected), or the `spaceMouse.connect` command, opens the browser's chooser. A device the site was
allowed once opens by itself at the next boot. The first time the basic path finds a mouse in a browser with WebHID
and no device allowed, a notice offers full access; its Allow runs `spaceMouse.connect` inside the click. Dismissing
it (✕ or Allow) is remembered per browser (`oip-web/space-mouse-full-access-asked`), so it never asks again. Settings
reads "<name>: connected with all buttons." on the full path and "<name>: working. Some buttons need full access." on
the basic one, and lists only the buttons the basic path can report. With neither API (Safari) it says the browser
can't use a 3D mouse.

## With the vendor's driver running (Windows)

Measured in Chrome on Windows with a SpaceMouse Enterprise and 3Dconnexion's driver running:

- **WebHID still works.** After Allow, every motion report (id 1) and button report (ids 3 and 28) arrives as without
  the driver. Whether the driver holds the device on macOS is not checked.
- **The Gamepad API lists the driver's pad, not the device.** Chrome names it `Unknown Gamepad (Vendor: beef Product:
  046d)` (Firefox's form would be `beef-046d-...`), with axes up to about 3.3, not the device's scale. The app never
  reads its axes or buttons (`isThreeDMouseDriverGamepad`, core). It takes the pad as a sign a 3D mouse is there: the
  watcher loads the device code on it, the full-access notice offers Allow (the WebHID chooser) when no device is
  allowed yet, and Settings reads "3D mouse found through its driver. Allow access to use it." with Connect.
- **The driver sends mouse-wheel events while the cap moves.** Every wheel event seen (deltaY ±100, deltaX 0, no
  Ctrl, deltaMode 0) came while the device's own motion was off zero. The wheel zooms the view, so the view would zoom
  twice. While a 3D mouse is in use, one capture-phase wheel listener on the window
  (`src/editor/spaceMouse/wheelGuard.ts`) cancels and stops every wheel event within 150 ms of the device last reading
  off zero. A wheel with the cap at rest zooms as usual.
- **The driver types real keystrokes for the buttons it maps to keys** (its Esc button gives a keydown `Escape`, its
  Ctrl button `Control`). No default assignment uses Esc, Alt, Shift or Ctrl, so nothing runs twice by default. When
  the driver's pad was seen, Settings notes under the buttons that such a button should be set to None.

## Vendor boundary

The app speaks raw HID to the device and needs no vendor SDK, driver or library, and works beside the vendor's driver
(above). Nothing from the vendor's software is used; the section above records only what reaches the browser while it
runs. Report layouts and button codes were read from the
device itself.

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
(`oip-web/space-mouse`, never in a document): mode, speed, translation and rotation speed, per-axis invert, lock
rotation, lock movement, dominant axis only, deadzone, and the button assignments.

## Camera contract

Each frame `applySpaceMouse` moves the camera by the latest motion, after the focus ease and before OrbitControls'
update. Rotation turns the camera about the orbit target at a fixed distance. Slide pans the camera and target
together. Push and pull dolly toward the target (the distance scales by `exp(-1.5 * tz * dt)`). A pilot session, a
freelook pan or an XR session blocks it, and freelook flies instead of orbiting.

A report older than 250 ms reads as zero, so an unplugged or silent device never leaves the camera running. Motion
and buttons act only while the page is visible and focused; losing the focus clears the motion and held buttons.
A gesture ends the camera's remembered-pose write the way any camera move does (`trackCameraSettle`).

## Buttons

A button name (or `code<N>` for a code the table lacks) maps to a command id in Settings. The defaults:

| Button | Command |
|---|---|
| Fit | `view.focus` |
| Top, Front, Right | `view.top`, `view.front`, `view.right` |
| ISO1 | `view.resetCamera` |
| Rotation lock | `spaceMouse.toggleRotationLock` |
| Menu | `spaceMouse.settings` (opens Settings at the 3D mouse section) |
| V1, V2, V3 | `spaceMouse.view1` .. `view3` |

A command runs as its button goes down. A saved-view button acts on release: held 800 ms or more it saves the camera's
resting pose into the slot, shorter it restores it. Saved views are per scene and per browser
(`oip-web/space-mouse-views`), not part of the document.

## Desktop permission

Electron shows no device chooser. `apps/desktop/hidPermission.cjs` answers `select-hid-device` itself with the first 3D
mouse in the list, only for the app's own pages, and grants the device permission to the same pages so `getDevices()`
returns the mouse at boot. No other HID device is offered. Electron's documentation says a device the
`setDevicePermissionHandler` grants is returned by `getDevices()` with no `requestDevice` first, so the desktop app
should open the mouse at boot with no click; this is not yet checked on a device. Chromium refuses `requestDevice`
without a user gesture, so the app never calls it at boot. If `getDevices()` proves empty there, the basic path still
moves the view and the notice offers the one click.

## Test hook and gate

`window.__oip.spaceMouse.feedReport(reportId, bytes)` (dev server or `?hook`) feeds a raw report through the same path
as a device, so no hardware is needed. The page must be visible and focused. `e2e/verify-spacemouse.mjs` (in
`npm run gates`) holds the directions in object mode, the distance kept by a twist, slide moving the target with the
camera, a wheel swallowed while the cap moves and zooming once it rests, the stale cut, the top button, saving and restoring a view, and Settings opening from the menu button. A
stand-in gamepad (`navigator.getGamepads` replaced before the app loads, listed by a `gamepadconnected` event) checks
the basic path: a held twist keeps turning, the notice and its remembered dismissal, the Settings status, and a pad
button running its command. A stand-in driver pad on a fresh page loads the device code, offers access, never moves
the view, and gives the driver status and the note about keys in Settings.
Unit tests: `src/core/spaceMouse.test.ts`, `src/render/viewport/spaceMouseNav.test.ts`,
`src/editor/spaceMouse/spaceMouse.test.ts`, `apps/desktop/hidPermission.test.cjs`.
