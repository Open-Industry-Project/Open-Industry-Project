import { App, PostMessageTransport, type McpUiDisplayMode } from '@modelcontextprotocol/ext-apps'

declare const __OIP_BUILD_VERSION__: string | undefined

interface Controls {
  show(options: { timeSeconds: number; view: 'home' | 'top'; partId?: string }): void
  display(fullscreen: boolean, supported: boolean): void
  dispose(): void
}

export async function connectViewer(controls: Controls) {
  const app = new App(
    { name: 'OIP palletizing line', version: typeof __OIP_BUILD_VERSION__ === 'string' ? __OIP_BUILD_VERSION__ : '0.0.0-dev' },
    { availableDisplayModes: ['inline', 'fullscreen'] },
    { webMcpBridge: false },
  )
  let disposed = false
  let fullscreen = false
  let pending = false

  function display(mode?: McpUiDisplayMode) {
    if (disposed) return
    if (mode) fullscreen = mode === 'fullscreen'
    const context = app.getHostContext()
    const inset = context?.safeAreaInsets
    document.body.style.padding = inset ? `${inset.top}px ${inset.right}px ${inset.bottom}px ${inset.left}px` : ''
    // Give the host an intrinsic height before it sizes a new inline frame.
    const size = context?.containerDimensions
    document.body.style.height = fullscreen || (size && 'height' in size) ? '' : 'clamp(360px, 68vw, 560px)'
    document.body.style.maxHeight = !fullscreen && size && 'maxHeight' in size && size.maxHeight !== undefined
      ? `${size.maxHeight}px` : ''
    controls.display(fullscreen, context?.availableDisplayModes?.includes(fullscreen ? 'inline' : 'fullscreen') ?? false)
  }

  // A host may send the tool result immediately after initialization, before the recording loads.
  app.addEventListener('toolresult', ({ structuredContent, isError }) => {
    if (disposed || isError || !structuredContent || typeof structuredContent !== 'object') return
    const { timeSeconds, view, partId } = structuredContent as Record<string, unknown>
    if (typeof timeSeconds !== 'number' || !Number.isFinite(timeSeconds) || (view !== 'home' && view !== 'top')) return
    controls.show({ timeSeconds, view, ...(typeof partId === 'string' ? { partId } : {}) })
  })
  app.addEventListener('hostcontextchanged', context => display(context.displayMode))
  app.onteardown = () => {
    disposed = true
    controls.dispose()
    return {}
  }
  await app.connect(new PostMessageTransport(window.parent, window.parent))
  display(app.getHostContext()?.displayMode)

  return {
    openLink: app.getHostCapabilities()?.openLinks
      ? (url: string) => app.openLink({ url })
      : undefined,
    selection(partId: string | null, name: string | null, timeSeconds: number, simulationTime: number) {
      const supported = app.getHostCapabilities()?.updateModelContext
      if (disposed || !supported) return
      const state = { partId, name: partId === null ? null : name, timeSeconds, simulationTime }
      // Only the latest selection accompanies the next turn. The recording stays in the viewer.
      void app.updateModelContext({
        ...(supported.structuredContent || !supported.text ? { structuredContent: state } : {}),
        ...(supported.text ? { content: [{ type: 'text', text: `OIP replay selection ${JSON.stringify(state)}` }] } : {}),
      }).catch(() => console.warn('The host could not save the replay selection.'))
    },
    fullscreen() {
      const mode = fullscreen ? 'inline' : 'fullscreen'
      if (disposed || pending || !app.getHostContext()?.availableDisplayModes?.includes(mode)) return
      pending = true
      void app.requestDisplayMode({ mode })
        .then(result => display(result.mode))
        .catch(() => console.warn('The host declined to change the display mode.'))
        .finally(() => { pending = false })
    },
  }
}
