// The app's half of the native menu (desktopMenuBridge.ts): hand main the menu, keep its greying current, and run
// what it sends back. Called by App on every render, after it publishes the command context.

import { useEffect, useRef } from 'react'
import { desktopMenuModel, menuChecked, menuEnablement, runMenuCommand } from '../commands'
import { useFocusMoveEverywhere } from '../dialogHost'
import { getOipMenuApi } from './desktopMenuBridge'
import { runTextEdit, withTextEdits } from './menuTextEdit'

export function useDesktopMenu(): void {
  // The native menu dispatches by command id; unknown or disabled ids are dropped by runCommand, so a
  // menu item whose enabled flag is one IPC hop stale can't do what the on-screen button refuses to.
  useEffect(() => {
    const api = getOipMenuApi()
    if (!api) return
    // a clicked Edit item edits the text being typed in, when the focus is in a text field (menuTextEdit.ts)
    return api.onCommand((id, viaChord) => {
      if (!viaChord && runTextEdit(id)) return
      runMenuCommand(id)
    })
  }, [])

  // The menu structure is data in commands.ts, so main renders it instead of holding a second copy of
  // every label. It is sent once. After that only the flags are sent, and only when they change, because this
  // effect runs on each render, which for a scene edit means every commit. One map carries both flags:
  // `<id>` is the item's enablement and `checked:<id>` a toggle's tick (main.cjs applyEnabled).
  const sentEnablement = useRef('')
  useEffect(() => {
    getOipMenuApi()?.setMenu?.(desktopMenuModel())
    sentEnablement.current = ''
  }, [])
  const pushEnablement = (): void => {
    const api = getOipMenuApi()
    if (!api?.setMenuEnabled) return
    const map = withTextEdits(menuEnablement())
    for (const [id, on] of Object.entries(menuChecked())) map[`checked:${id}`] = on
    const key = JSON.stringify(map)
    if (key === sentEnablement.current) return
    sentEnablement.current = key
    api.setMenuEnabled(map)
  }
  useEffect(pushEnablement)
  // the Edit items also depend on whether the focus is in a text field, which moves without a render
  useFocusMoveEverywhere(pushEnablement)
}
