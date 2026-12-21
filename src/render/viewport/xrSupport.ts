/**
 * Does this browser have an immersive-vr runtime: a headset's own browser, a PC headset behind
 * Chromium's OpenXR backend, or an emulator (IWER / the Immersive Web Emulator)?
 *
 * WebXR presents via a WebGL 2 layer. Probe at startup so an immersive
 * session can keep the same wgpu device, scene and canvas throughout Play.
 *
 * Bounded: a runtime that is slow to answer must not delay the first frame, so the probe
 * gives up after `timeoutMs` and reports false. Any rejection (a permissions policy that denies
 * `xr-spatial-tracking`, an embedder without XR) is false too.
 */
export const XR_PROBE_TIMEOUT_MS = 500

export async function immersiveVRSupported(
  xr: Pick<XRSystem, 'isSessionSupported'> | undefined = typeof navigator !== 'undefined' ? navigator.xr : undefined,
  timeoutMs = XR_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  if (!xr) return false
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const answer = xr.isSessionSupported('immersive-vr').then(
      (ok) => ok === true,
      () => false,
    )
    const giveUp = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs)
    })
    return await Promise.race([answer, giveUp])
  } catch {
    return false // isSessionSupported threw synchronously
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
