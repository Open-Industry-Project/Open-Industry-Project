// WebHID for a 3Dconnexion 3D mouse. Electron shows no device picker, so the app answers the request itself:
// the first 3D mouse in the list, and only for the app's own pages. Nothing else on the HID bus is offered.

const LOGITECH = 0x046d
const THREEDCONNEXION = 0x256f

// 3Dconnexion mice use vendor 0x256f. Older ones report as Logitech with a product id in 0xc600..0xc6ff.
function isThreeDMouse(vendorId, productId) {
  if (vendorId === THREEDCONNEXION) return true
  return vendorId === LOGITECH && productId >= 0xc600 && productId <= 0xc6ff
}

// The deviceId of the first 3D mouse in a select-hid-device list, or '' to cancel the request.
function pickHidDevice(deviceList) {
  const found = (deviceList || []).find((d) => isThreeDMouse(d.vendorId, d.productId))
  return found ? found.deviceId : ''
}

// isAppContents(wc, url) and isAppUrl(url) are main.cjs's own trust rules; contentsOf(frame) maps a frame
// to its webContents (electron's webContents.fromFrame).
function installHidPermissions(session, isAppContents, isAppUrl, contentsOf) {
  session.on('select-hid-device', (event, details, callback) => {
    event.preventDefault()
    const frame = details && details.frame
    const wc = frame ? contentsOf(frame) : null
    callback(wc && isAppContents(wc, frame.url) ? pickHidDevice(details.deviceList) : '')
  })
  // Lets getDevices() hand back a mouse the user already chose, so it reconnects at boot.
  session.setDevicePermissionHandler(
    (details) =>
      details.deviceType === 'hid' &&
      isThreeDMouse(details.device.vendorId, details.device.productId) &&
      isAppUrl(details.origin),
  )
}

module.exports = { isThreeDMouse, pickHidDevice, installHidPermissions }
