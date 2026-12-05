import { useState } from 'react'
import type { ReactElement } from 'react'
import { collabServerPref, defaultCollabUrl, isCollabServerUrl, setCollabServerPref } from '../../../collab/collabServer'
import { allowedModuleCount, forgetAllowedModules } from '../../../collab/moduleTrust'
import { getDisplayName, setDisplayName } from '../../../collab/session'
import { defineMessages, t } from '../../../core/i18n'
import { Group, keepKeys, Row } from './shared'

const M = defineMessages('settings', {
  liveEditing: 'Live editing',
  yourName: 'Your name',
  yourNameHint: 'shown to others in a shared project; empty shows an animal',
  collabServer: 'Collaboration server',
  collabServerHint: "where the rooms you start are kept, as ws:// or wss://; empty uses the Open Industry Project's server. Links you share name it.",
  collabServerBad: 'not a ws:// or wss:// address, so the default server stays',
  namePlaceholder: 'shown to collaborators',
  allowedPrograms: 'Compiled programs allowed in shared projects',
  allowedHint: {
    one: '{count} program; a forgotten one asks again when its shared project is next opened',
    other: '{count} programs; a forgotten one asks again when its shared project is next opened',
  },
  forgetAll: 'Forget all',
})

/**
 * Who you are in a room, and what this browser has allowed rooms to run.
 *
 * The name is also in the Share popover, but that popover is not offered on a view link, so this is where someone
 * watching a room sets a name instead of the default animal. An allowed compiled program (moduleTrust.ts) is
 * remembered for good, and a security decision needs a way to take it back; this is it. They are shown as a count
 * because they are stored as hashes. The row shows only when there is one.
 */
export function LiveEditingGroup(): ReactElement {
  const [allowed, setAllowed] = useState(() => allowedModuleCount())
  // decided once per open, so Forget all greys the button out instead of removing the row under the pointer
  const [listAllowed] = useState(allowed > 0)
  const [serverBad, setServerBad] = useState(false)
  return (
    <Group title={t(M.liveEditing)}>
      <Row label={t(M.yourName)} hint={t(M.yourNameHint)}>
        <input
          className="setting-input"
          data-testid="setting-display-name"
          type="text"
          maxLength={40}
          placeholder={t(M.namePlaceholder)}
          defaultValue={getDisplayName()}
          onChange={(e) => setDisplayName(e.target.value)}
          onKeyDown={keepKeys}
        />
      </Row>
      <Row label={t(M.collabServer)} hint={serverBad ? t(M.collabServerBad) : t(M.collabServerHint)}>
        <input
          className="setting-input"
          data-testid="setting-collab-server"
          type="text"
          maxLength={256}
          placeholder={defaultCollabUrl()}
          defaultValue={collabServerPref() ?? ''}
          onChange={(e) => {
            const v = e.target.value.trim()
            const ok = v === '' || isCollabServerUrl(v)
            setServerBad(!ok)
            if (ok) setCollabServerPref(v === '' ? null : v)
          }}
          onKeyDown={keepKeys}
        />
      </Row>
      {listAllowed && (
        <Row label={t(M.allowedPrograms)} hint={t(M.allowedHint, { count: allowed })}>
          <button
            type="button"
            className="setting-button"
            data-testid="setting-forget-allowed"
            disabled={allowed === 0}
            onClick={() => {
              forgetAllowedModules()
              setAllowed(allowedModuleCount())
            }}
          >
            {t(M.forgetAll)}
          </button>
        </Row>
      )}
    </Group>
  )
}
