// The cameras of the live link (docs/live-link.md, "Cameras"): the parts' camera links, listed, and a picture from
// one, encoded for the shell to send. The view draws the picture (render/viewport/cameraFeeds.ts); nothing is drawn
// while no client asks.

import type { CameraFeedInfo, CameraFrame } from '../../render/viewport/cameraFeeds'
import { focalPx } from '../../core/parts/partCamera'
import { encodePng16 } from './png16'

export type CameraFormat = 'jpeg' | 'png'

/** A picture as the shell sends it. `time` is the simulated seconds it shows. */
export interface LiveFrame {
  /** the most pictures a second this camera is asked for */
  fps: number
  time: number
  format: CameraFormat
  bytes: Uint8Array
}

/** What the live link asks of the cameras. */
export interface LiveCameras {
  list(): LiveCameraInfo[]
  frame(id: string, format: CameraFormat, quality: number): Promise<LiveFrame | null>
}

/** the canvas pictures are encoded on, kept while their size holds */
let canvas: OffscreenCanvas | null = null

/** A colour picture as the image file a client is sent. */
async function encodeColor(rgba: Uint8Array<ArrayBuffer>, width: number, height: number, format: CameraFormat, quality: number): Promise<Uint8Array> {
  if (canvas?.width !== width || canvas.height !== height) canvas = new OffscreenCanvas(width, height)
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('no 2D canvas to encode a camera frame')
  ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.length), width, height), 0, 0)
  const blob = await canvas.convertToBlob(format === 'png' ? { type: 'image/png' } : { type: 'image/jpeg', quality })
  return new Uint8Array(await blob.arrayBuffer())
}

/** A camera as a client sees it listed: with its pinhole intrinsics in pixels (OpenCV's convention, the centre of
 *  the top-left pixel at 0, 0), so a depth picture turns into points without working them out. */
export type LiveCameraInfo = CameraFeedInfo & { fx: number; fy: number; cx: number; cy: number }

function withIntrinsics(c: CameraFeedInfo): LiveCameraInfo {
  const f = focalPx(c)
  return { ...c, fx: f, fy: f, cx: c.width / 2 - 0.5, cy: c.height / 2 - 0.5 }
}

/** The cameras of the parts `feeds` draws. `time`: the simulated seconds now. A depth camera's picture is always a
 *  16-bit PNG, whatever format was asked for. */
export function liveCameras(feeds: { list(): CameraFeedInfo[]; capture(id: string): Promise<CameraFrame | null> }, time: () => number): LiveCameras {
  return {
    list: () => feeds.list().map(withIntrinsics),
    async frame(id, format, quality) {
      const at = time()
      const frame = await feeds.capture(id)
      if (!frame) return null
      const { width, height, fps } = frame.camera
      if ('mm' in frame) return { fps, time: at, format: 'png', bytes: await encodePng16(frame.mm, width, height) }
      return { fps, time: at, format, bytes: await encodeColor(frame.rgba, width, height, format, quality) }
    },
  }
}
