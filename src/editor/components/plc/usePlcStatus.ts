import { useEffect, useEffectEvent, useState } from 'react'
import type { EditorController } from '../../controller'

// Link events report connection changes. Counters also need polling while they can change.
export function usePlcStatus<S extends object>(controller: EditorController, read: () => Readonly<S>, interval: number | null): S {
  const [status, setStatus] = useState<S>(() => ({ ...read() }))
  const sample = useEffectEvent(() => setStatus({ ...read() }))
  useEffect(() => {
    const take = (): void => sample()
    take()
    const off = controller.onExternalPlcStatus(take)
    const timer = interval === null ? undefined : window.setInterval(take, interval)
    return () => {
      off()
      if (timer !== undefined) window.clearInterval(timer)
    }
  }, [controller, interval])
  return status
}
