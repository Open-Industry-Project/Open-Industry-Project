// Development only. Use the emulator's session container so the controls
// appear and disappear with the headset, without a second 3D viewport.
import { createRoot } from 'react-dom/client'
import { useState } from 'react'
import type { XRDevice } from 'iwer'
import { defineMessages, t } from '../core/i18n'
import { quatFromYXZ } from '../core/math'
import './xrEmulator.css'

const M = defineMessages('xrEmulator', {
  title: 'Headset emulator', headset: 'Headset', left: 'Left controller', right: 'Right controller',
  x: 'X (m)', y: 'Y (m)', z: 'Z (m)', yaw: 'Yaw (°)', pitch: 'Pitch (°)', roll: 'Roll (°)',
  reset: 'Reset pose', stereo: 'Stereo', exit: 'End session',
  forward: 'Forward', side: 'Strafe', turn: 'Turn', trigger: 'Trigger', squeeze: 'Grip',
})

interface SliderProps {
  label: string
  min: number
  max: number
  value: number
  set: (value: number) => void
  spring?: boolean
}

function Slider({ label, min, max, value, set, spring }: SliderProps) {
  const release = () => { if (spring) set(0) }
  return <label>
    {label}
    <input type="range" min={min} max={max} step={max > 10 ? 1 : 0.01} value={value}
      onChange={e => set(e.target.valueAsNumber)} onPointerUp={release} onPointerCancel={release} onBlur={release} onKeyUp={release} />
    <output>{+value.toFixed(2)}</output>
  </label>
}

function Pose({ device, hand }: { device: XRDevice; hand: 'headset' | 'left' | 'right' }) {
  const part = hand === 'headset' ? device : device.controllers[hand]
  const [home] = useState(() => part ? [part.position.x, part.position.y, part.position.z, 0, 0, 0] : [])
  const [pose, update] = useState(home)
  if (!part) return null
  function change(next: number[]) {
    update(next)
    const [x, y, z, pitch, yaw, roll] = next
    const rad = Math.PI / 180
    part!.position.set(x!, y!, z!)
    if (next === home) part!.quaternion.set(0, 0, 0, 1)
    else part!.quaternion.set(...quatFromYXZ(pitch! * rad, yaw! * rad, roll! * rad))
  }
  return <details>
    <summary>{t(M[hand])}</summary>
    {([M.x, M.y, M.z, M.pitch, M.yaw, M.roll]).map((key, i) =>
      <Slider key={key} label={t(key)} value={pose[i]!} min={i === 1 ? 0 : i < 3 ? -3 : -180} max={i < 3 ? 3 : 180}
        set={v => change(pose.map((n, j) => j === i ? v : n))} />)}
    <button type="button" onClick={() => change(home)}>{t(M.reset)}</button>
  </details>
}

function Controls({ device }: { device: XRDevice }) {
  const [stick, setStick] = useState([0, 0, 0])
  const buttons = (['left', 'right'] as const).map(hand => {
    const pad = device.controllers[hand]
    if (!pad) return null
    return <div key={hand}>
      <strong>{t(M[hand])}</strong>
      {(['trigger', 'squeeze'] as const).map(button => {
        const release = () => pad.updateButtonValue(button, 0)
        return <button key={button} type="button" onPointerDown={e => {
          e.currentTarget.setPointerCapture(e.pointerId)
          pad.updateButtonValue(button, 1)
        }} onLostPointerCapture={release} onBlur={release}
          onKeyDown={e => { if (e.currentTarget.matches(':active')) pad.updateButtonValue(button, 1) }}
          onKeyUp={release}>{t(M[button])}</button>
      })}
    </div>
  })
  return <details open className="oip-xr-emulator" onKeyDown={e => e.stopPropagation()}>
    <summary>{t(M.title)}</summary>
    {([M.side, M.forward, M.turn]).map((label, i) =>
      <Slider key={label} label={t(label)} value={stick[i]!} min={-1} max={1} spring set={v => {
        const next = stick.map((n, j) => j === i ? v : n)
        device.controllers.left?.updateAxes('thumbstick', next[0]!, -next[1]!)
        device.controllers.right?.updateAxes('thumbstick', next[2]!, 0)
        setStick(next)
      }} />)}
    {buttons}
    <Pose hand="headset" device={device} />
    <Pose hand="left" device={device} />
    <Pose hand="right" device={device} />
    <div>
      <label><input type="checkbox" defaultChecked={device.stereoEnabled}
        onChange={e => { device.stereoEnabled = e.target.checked }} />{t(M.stereo)}</label>
      <button type="button" onClick={() => void device.activeSession?.end()}>{t(M.exit)}</button>
    </div>
  </details>
}

export function showControls(device: XRDevice) {
  const controls = document.createElement('div')
  device.canvasContainer.appendChild(controls)
  createRoot(controls).render(<Controls device={device} />)
}
