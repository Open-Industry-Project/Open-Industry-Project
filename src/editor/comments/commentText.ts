// The words the pins and the Comments dock share.

import { defineMessages, t } from '../../core/i18n'
import type { CommentType } from '../../core/project/projectComment'
import type { CommentRefusal } from './commentActions'

/** message ids: resolve with t() while rendering */
export const TYPE_LABEL: Record<CommentType, string> = defineMessages('commentType', {
  issue: 'Issue',
  suggestion: 'Suggestion',
  question: 'Question',
})

/** why a comment or a reply was not kept: message ids, as above */
export const REFUSAL_TEXT: Record<CommentRefusal, string> = defineMessages('commentRefused', {
  off: 'View links cannot comment here now. Your text is still here.',
  busy: 'Too many comments for now. Your text is still here: try again later.',
  full: 'This project takes no more comments from view links.',
  gone: 'This comment was deleted.',
  offline: 'No answer from the server. Your text is still here: try again.',
  notKept: 'This could not be kept.',
})

const M = defineMessages('commentAge', {
  now: 'just now',
  minutes: { one: '{count} min ago', other: '{count} min ago' },
  hours: { one: '{count} h ago', other: '{count} h ago' },
  days: { one: '{count} day ago', other: '{count} days ago' },
})

/** How long ago an ISO time was; the date once it is more than a month. */
export function ageText(iso: string, now = Date.now()): string {
  const minutes = Math.floor((now - Date.parse(iso)) / 60000)
  if (minutes < 1) return t(M.now)
  if (minutes < 60) return t(M.minutes, { count: minutes })
  if (minutes < 1440) return t(M.hours, { count: Math.floor(minutes / 60) })
  if (minutes < 43200) return t(M.days, { count: Math.floor(minutes / 1440) })
  return new Date(iso).toLocaleDateString()
}
