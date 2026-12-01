// The cameras of the live link (docs/live-link.md, "Cameras"): the parts' camera links, listed, and a picture from
// one, encoded for the shell to send. The view draws the picture (render/viewport/cameraFeeds.ts); nothing is drawn
// while no client asks.

import type { CameraFeedInfo, CameraFrame } from '../../render/viewport/cameraFeeds'

export type CameraFormat = 'jpeg' | 'png'

/** A picture as the shell sends it. `time` is the simulated seconds it shows. */
export interface LiveFrame {
  camera: string
  width: number
  height: number
  /** the most pictures a second this camera is asked for */
  fps: number
  time: number
  format: CameraFormat
  bytes: Uint8Array
}

/** What the live link asks of the cameras. */
export interface LiveCameras {
  list(): CameraFeedInfo[]
  frame(id: string, format: CameraFormat, quality: number): Promise<LiveFrame | null>
}

/** A frame as the image file a client is sent. */
export async function encodeFrame(frame: CameraFrame, format: CameraFormat, quality: number): Promise<Uint8Array> {
  const canvas = new OffscreenCanvas(frame.width, frame.height)
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('no 2D canvas to encode a camera frame')
  ctx.putImageData(new ImageData(new Uint8ClampedArray(frame.rgba.buffer, frame.rgba.byteOffset, frame.rgba.length), frame.width, frame.height), 0, 0)
  const blob = await canvas.convertToBlob(format === 'png' ? { type: 'image/png' } : { type: 'image/jpeg', quality })
  return new Uint8Array(await blob.arrayBuffer())
}

/** The cameras of the parts `feeds` draws. `time`: the simulated seconds now. */
export function liveCameras(feeds: { list(): CameraFeedInfo[]; capture(id: string): Promise<CameraFrame | null> }, time: () => number): LiveCameras {
  return {
    list: () => feeds.list(),
    async frame(id, format, quality) {
      const at = time()
      const fps = feeds.list().find((c) => c.id === id)?.fps
      const frame = fps === undefined ? null : await feeds.capture(id)
      if (!frame || fps === undefined) return null
      return { camera: id, width: frame.width, height: frame.height, fps, time: at, format, bytes: await encodeFrame(frame, format, quality) }
    },
  }
}
