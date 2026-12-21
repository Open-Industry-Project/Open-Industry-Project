import { createPlayer } from '../src/render/embedded/player'
import icon from '../public/oip-icon.svg?inline'
import type { Replay } from './codec'
import './style.css'

const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const clock = (seconds: number) => {
  const ticks = Math.round(seconds * 10)
  return Math.floor(ticks / 600) + ':' + ((ticks % 600) / 10).toFixed(1).padStart(4, '0')
}

function label(button: HTMLElement, value: string) {
  button.title = value
  button.setAttribute('aria-label', value)
}

export function displayMode(active: boolean, supported: boolean) {
  get('fullscreen').hidden = !supported
  label(get('fullscreen'), active ? 'Exit fullscreen' : 'Enter fullscreen')
}

export function showError(error: Error) {
  console.error(error)
  get('status').textContent = 'Could not open the 3D replay. ' + error.message
}

interface Host {
  selection(id: string | null, name: string | null, seconds: number, simulationTime: number): void
  fullscreen(): void
}

export async function mountViewer({ capture, names, camera, stats }: Replay, host?: Host) {
  get<HTMLImageElement>('mark').src = icon
  const canvas = get<HTMLCanvasElement>('scene')
  const play = get('play')
  const scrub = get<HTMLInputElement>('timeline')
  const speed = get<HTMLSelectElement>('speed')
  const events = get<HTMLSelectElement>('events')
  const top = get('top')
  const fullscreen = get('fullscreen')
  const end = stats.duration
  let time = 0
  let playing = false
  let last = 0
  let animation = 0

  function showPart(id: string | null, notify = true) {
    get('selection').hidden = !id
    get('part-name').textContent = id ? names[id] || 'Equipment' : ''
    get('part-id').textContent = id || ''
    if (!notify) return
    if (host) return host.selection(id, id && names[id] || null, time, stats.start + time)
    // Only the opt-in, read-only embed reports clicks, never the project or program.
    if (window.parent !== window && location.hash === '#selection') {
      window.parent.postMessage({ type: 'oip:selection', id, name: id && names[id], time: time + stats.start }, '*')
    }
  }
  const player = await createPlayer(canvas, capture, showPart, camera)
  canvas.addEventListener('pointerup', () => { top.ariaPressed = String(player.isTop) })
  get('clear').onclick = () => { player.select(null); showPart(null); canvas.focus() }
  get('reset').onclick = () => { player.reset(); top.ariaPressed = 'false' }
  top.onclick = () => {
    const overhead = top.ariaPressed !== 'true'
    player.setView(overhead ? 'top' : 'home')
    top.ariaPressed = String(overhead)
  }
  get('recording').textContent = 'Recorded from ' + stats.start + ' to ' + (stats.start + end) + ' seconds at ' + stats.fps + ' fps.'
  get('end').textContent = clock(end)
  scrub.max = String(end)
  function seek(seconds: number) {
    time = Math.max(0, Math.min(end, seconds))
    player.draw(time)
    scrub.value = String(time)
    scrub.style.setProperty('--progress', (time / end * 100) + '%')
    get('time').textContent = clock(time)
  }
  function tick(now: number) {
    // A suspended tab or a slow graphics driver can otherwise skip a whole transfer.
    const delta = Math.min(0.2, Math.max(0, (now - last) / 1000))
    last = now
    seek(time + delta * Number(speed.value))
    if (time >= end) setPlaying(false)
    else animation = requestAnimationFrame(tick)
  }
  function setPlaying(active: boolean) {
    playing = active
    cancelAnimationFrame(animation)
    if (active) {
      if (time === end) seek(0)
      last = performance.now()
      animation = requestAnimationFrame(tick)
    }
    play.classList.toggle('playing', active)
    label(play, active ? 'Pause' : 'Play')
  }
  function step(direction: number) {
    setPlaying(false)
    // Seek to the adjacent sample on the requested side of a fractional pose.
    const position = time * stats.fps
    const frame = direction > 0 ? Math.floor(position + 1e-9) + 1 : Math.ceil(position - 1e-9) - 1
    seek(frame / stats.fps)
  }
  play.onclick = () => setPlaying(!playing)
  get('back').onclick = () => step(-1)
  get('forward').onclick = () => step(1)
  scrub.oninput = () => { setPlaying(false); seek(scrub.valueAsNumber) }
  events.onchange = () => {
    setPlaying(false)
    seek(events.value === 'pick' ? stats.pick : stats.place)
    events.selectedIndex = 0
  }
  speed.onchange = () => { get('rate').querySelector('span')!.textContent = speed.value + '×' }
  document.addEventListener('keydown', event => {
    if (event.altKey || event.metaKey || event.ctrlKey || event.target instanceof HTMLSelectElement) return
    if (event.code === 'Space' && !(event.target instanceof HTMLButtonElement)) {
      event.preventDefault()
      if (!event.repeat) setPlaying(!playing)
    }
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault()
      step(event.key === 'ArrowRight' ? 1 : -1)
    }
  })
  if (host) {
    fullscreen.onclick = host.fullscreen
  } else {
    displayMode(false, document.fullscreenEnabled)
    fullscreen.onclick = async () => {
      if (document.fullscreenElement) await document.exitFullscreen()
      else await document.documentElement.requestFullscreen()
    }
    document.onfullscreenchange = () => displayMode(!!document.fullscreenElement, true)
  }
  document.onvisibilitychange = () => { last = performance.now() }
  function dispose() {
    setPlaying(false)
    player.dispose()
  }
  window.addEventListener('pagehide', event => { if (!event.persisted) dispose() })
  seek(0)
  get('status').hidden = true
  document.body.dataset.ready = 'true'
  setPlaying(!host && !window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  return {
    dispose,
    show({ timeSeconds, view, partId }: { timeSeconds: number; view: 'home' | 'top'; partId?: string }) {
      setPlaying(false)
      player.setView(view)
      top.ariaPressed = String(view === 'top')
      const id = partId && capture.partIds.includes(partId) ? partId : null
      player.select(id)
      showPart(id, false)
      seek(timeSeconds)
    },
  }
}
