// The WebHID rules for a 3D mouse (hidPermission.cjs). Plain Node: `node apps/desktop/hidPermission.test.cjs`.

const assert = require('node:assert/strict')
const { isThreeDMouse, pickHidDevice, installHidPermissions } = require('./hidPermission.cjs')

// 1. which devices count
assert.equal(isThreeDMouse(0x256f, 0x0001), true, '3Dconnexion, any product')
assert.equal(isThreeDMouse(0x256f, 0xc635), true)
assert.equal(isThreeDMouse(0x046d, 0xc626), true, 'Logitech-era 3D mouse')
assert.equal(isThreeDMouse(0x046d, 0xc600), true, 'range start')
assert.equal(isThreeDMouse(0x046d, 0xc6ff), true, 'range end')
assert.equal(isThreeDMouse(0x046d, 0xc52b), false, 'a Logitech receiver')
assert.equal(isThreeDMouse(0x046d, 0xc700), false, 'just past the range')
assert.equal(isThreeDMouse(0x1234, 0xc626), false, 'other vendor')

// 2. picking
const list = [
  { deviceId: 'kbd', vendorId: 0x046d, productId: 0xc52b },
  { deviceId: 'sm', vendorId: 0x256f, productId: 0xc635 },
  { deviceId: 'sm2', vendorId: 0x256f, productId: 0xc62e },
]
assert.equal(pickHidDevice(list), 'sm', 'first 3D mouse')
assert.equal(pickHidDevice([list[0]]), '', 'none')
assert.equal(pickHidDevice([]), '')
assert.equal(pickHidDevice(undefined), '')

// 3. handlers with a fake session
const handlers = {}
let permissionHandler = null
const fake = { on: (n, f) => (handlers[n] = f), setDevicePermissionHandler: (f) => (permissionHandler = f) }
const APP = 'http://localhost:5173/app/'
installHidPermissions(
  fake,
  (wc, url) => url.startsWith('http://localhost:5173') || wc.id === 9,
  (url) => url === 'http://localhost:5173',
  (frame) => frame.wc,
)

const ask = (frame) => {
  let prevented = false
  let answer
  handlers['select-hid-device']({ preventDefault: () => (prevented = true) }, { frame, deviceList: list }, (id) => (answer = id))
  assert.equal(prevented, true, 'default picker suppressed')
  return answer
}
assert.equal(ask({ url: APP, wc: { id: 1 } }), 'sm', 'app frame gets the mouse')
assert.equal(ask({ url: 'about:blank', wc: { id: 9 } }), 'sm', 'popout gets the mouse')
assert.equal(ask({ url: 'https://evil.example/', wc: { id: 2 } }), '', 'foreign frame refused')
assert.equal(ask({ url: APP, wc: null }), '', 'no contents refused')
assert.equal(ask(undefined), '', 'no frame refused')

const mouse = { vendorId: 0x256f, productId: 1 }
assert.equal(permissionHandler({ deviceType: 'hid', origin: 'http://localhost:5173', device: mouse }), true)
assert.equal(permissionHandler({ deviceType: 'hid', origin: 'https://evil.example', device: mouse }), false, 'foreign origin')
assert.equal(permissionHandler({ deviceType: 'hid', origin: 'http://localhost:5173', device: { vendorId: 1, productId: 1 } }), false, 'not a 3D mouse')
assert.equal(permissionHandler({ deviceType: 'usb', origin: 'http://localhost:5173', device: mouse }), false, 'not hid')

console.log('hidPermission: ok')
