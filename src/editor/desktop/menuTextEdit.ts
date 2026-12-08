// The native Edit menu while the caret is in a text field. Its items are the scene's commands (Undo, Cut, Copy,
// Paste, Delete, Select All), and a chord pressed in a text field never reaches them (dialogHost.ts
// keyBelongsToTarget). A clicked item has no key event to judge, so it is judged here: with the focus in text, the
// item edits the text, as its chord would have.

import { TEXT_INPUT } from '../../core/keymap'
import { activeDocument, isElement } from '../dialogHost'
import { getOipMenuApi, type TextEdit } from './desktopMenuBridge'

const TEXT_EDITS: Readonly<Record<string, TextEdit>> = {
  'edit.undo': 'undo',
  'edit.redo': 'redo',
  'edit.cut': 'cut',
  'edit.copy': 'copy',
  'edit.paste': 'paste',
  'edit.delete': 'delete',
  'edit.selectAll': 'selectAll',
}

/** The focus is in a text field, a code editor included, of the window the user is in. */
export function typingInText(): boolean {
  if (typeof window === 'undefined') return false
  const el = activeDocument().activeElement
  if (!isElement(el)) return false
  if (el.isContentEditable || el.tagName === 'TEXTAREA') return true
  return el.tagName === 'INPUT' && TEXT_INPUT.has((el as HTMLInputElement).type)
}

/**
 * Do a menu command as a text edit, when it is one and the focus is in text. False when the command is the scene's
 * to run. The shell does the edit (main.cjs `menu:textEdit`), since the focus may be in a popped-out window.
 */
export function runTextEdit(id: string): boolean {
  const edit = TEXT_EDITS[id]
  const ask = getOipMenuApi()?.textEdit
  if (!edit || !ask || !typingInText()) return false
  ask(edit)
  return true
}

/** The enablement map with the text edits on while the focus is in text: there is always text to act on. */
export function withTextEdits(enabled: Record<string, boolean>): Record<string, boolean> {
  if (!getOipMenuApi()?.textEdit || !typingInText()) return enabled
  const out = { ...enabled }
  for (const id of Object.keys(TEXT_EDITS)) if (id in out) out[id] = true
  return out
}
