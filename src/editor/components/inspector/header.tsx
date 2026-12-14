// --- the Inspector's header band: one for every view (a part, a rig node, a mixed selection, the scene) ---

import { useState, type ReactNode } from 'react'
import { defineMessages, t } from '../../../core/i18n'

const M = defineMessages('inspector.header', {
  about: 'About this part',
})

export function InfoToggle({ label, open, toggle }: { label: string; open: boolean; toggle: () => void }) {
  return <button type="button" className="inspector-head-action inspector-info" title={label}
    aria-label={label} aria-expanded={open} onClick={toggle}>
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <circle cx="8" cy="8" r="6.2" />
      <path d="M8 7.3v4" strokeLinecap="round" />
      <circle cx="8" cy="4.9" r=".85" fill="currentColor" stroke="none" />
    </svg>
  </button>
}

/**
 * The band at the top of the Inspector naming what it shows. Every view has one, so the panel reads the same
 * whatever is selected. `icon` reserves the picture's slot: a part always passes it (its src undefined while there
 * is no picture yet, which keeps the name where it will be once there is); a view with no picture leaves it out. A
 * type with no 3-D form to picture (PartDef.glyph: an annotation, a group) passes its glyph, as its catalog card does.
 * `actions` sit at the band's right end: small icon buttons for what can be done with the selection itself.
 */
export function InspectorHeader({
  title,
  subtitle,
  description,
  tooltip,
  icon,
  actions,
}: {
  title: string
  subtitle?: string
  description?: string
  tooltip?: string
  icon?: { src: string | undefined } | { glyph: string }
  actions?: ReactNode
}) {
  const [showInfo, setShowInfo] = useState(false)
  return <>
    <div className="inspector-category">
      {icon && 'glyph' in icon && (
        <span className="inspector-category-icon inspector-category-glyph" aria-hidden="true">
          {icon.glyph}
        </span>
      )}
      {icon && 'src' in icon && (
        // keyed by source: an image hidden after a failed load must not stay hidden for the next selection
        <img
          key={icon.src ?? 'none'}
          className="inspector-category-icon"
          src={icon.src}
          alt=""
          draggable={false}
          style={icon.src ? undefined : { visibility: 'hidden' }}
          onError={(e) => {
            e.currentTarget.style.visibility = 'hidden'
          }}
        />
      )}
      <span className="inspector-category-name" title={tooltip}>
        {title}
        {subtitle && <small>{subtitle}</small>}
      </span>
      {(actions || description) && <span className="inspector-head-actions">
        {description && <InfoToggle label={t(M.about)} open={showInfo} toggle={() => setShowInfo(!showInfo)} />}
        {actions}
      </span>}
    </div>
    {description && showInfo && <p className="inspector-explanation" data-testid="inspector-description">{description}</p>}
  </>
}
