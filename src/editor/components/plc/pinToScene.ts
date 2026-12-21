import { defineMessages, t } from '../../../core/i18n'
import { activeDocument, isElement } from '../../dialogHost'
import type { MenuItem } from '../inspector/menu'

const M = defineMessages('plcScenePin', {
  pin: 'Pin to Scene',
  hint: 'Click in the scene to place a live readout of {name}',
  noValue: 'Choose a single variable or member to pin',
})

export function pinToSceneItem(testid: string, name: string | null, pin: ((name: string) => void) | undefined): MenuItem {
  return {
    label: t(M.pin),
    testid,
    title: name === null ? t(M.noValue) : t(M.hint, { name }),
    disabled: !pin || name === null,
    onClick: () => {
      if (!pin || name === null) return
      // The menu restores focus to the code editor on close. Release it so Escape cancels placement.
      window.setTimeout(() => {
        const active = activeDocument().activeElement
        if (isElement(active)) active.blur()
        if (!document.hasFocus()) window.focus()
        pin(name)
      }, 0)
    },
  }
}
