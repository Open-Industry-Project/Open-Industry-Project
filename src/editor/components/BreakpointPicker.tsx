import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { watchHas } from '../../core/watchTable'
import { defineMessages, t } from '../../core/i18n'
import { deviceTags } from '../../plc/bindings'
import type { EditorController } from '../controller'
import { setIntervalOnScreen } from '../dialogHost'
import { readyModule } from '../program/plcModule'
import { surfaceFor } from '../program/programWorkerClient'
import { suggestWatchNames } from '../program/watchSuggest'
import { breakpointTags, type BreakpointTags } from '../program/breakpointTags'

const M = defineMessages('breakpointPicker', {
  key: 'Exact PLC watch key', search: 'Search PLC variables', inputs: 'Inputs', outputs: 'Outputs',
  internal: 'Internal variables', none: 'No matching variables', loading: 'Reading the program…',
  more: { one: '{count} more match. Keep typing.', other: '{count} more matches. Keep typing.' },
})

export function useBreakpointTags(controller: EditorController, enabled = true) {
  const state = controller.store.getState()
  const module = readyModule(state)
  const [tags, setTags] = useState<BreakpointTags>()
  const live = state.running || state.liveFollowing
  const { stProgram: source, controller: table, stScanMs: scanMs } = state
  useEffect(() => {
    if (!enabled) return
    let active = true
    setTags(undefined)
    void surfaceFor({ source, controller: table, scanMs, module }).then(surface => {
      if (active) setTags(breakpointTags(surface, live ? controller.plcWatch : null, controller.plcAliases))
    }).catch(() => {
      if (active) setTags(breakpointTags(null, live ? controller.plcWatch : null))
    })
    return () => { active = false }
  }, [controller, live, source, table, scanMs, module, enabled])
  const owners = useMemo(() => {
    const map = new Map<string, Set<string>>()
    if (!tags) return map
    for (const device of deviceTags(state.scene.parts)) {
      if (!device.enabled) continue
      for (const field of device.fields) {
        const key = tags.resolve(field.value)
        if (!key) continue
        const uses = map.get(key) ?? new Set<string>()
        uses.add(device.name || device.id)
        map.set(key, uses)
      }
    }
    return map
  }, [state.scene.parts, tags])
  return { controller, tags, owners }
}

export function BreakpointPicker({ catalog, value, change }: {
  catalog: ReturnType<typeof useBreakpointTags>
  value: string
  change: (value: string) => void
}) {
  const { tags, controller, owners } = catalog
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  const [image, setImage] = useState(() => controller.plcWatch)
  const id = useId()
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const query = value.trim().toLowerCase()
  const { rows, more } = useMemo(() => {
    if (!open || !tags) return { rows: [], more: 0 }
    const { shown, more } = query ? suggestWatchNames(tags.index, query, new Set(), 60)
      : { shown: tags.index.names.slice(0, 60), more: Math.max(0, tags.index.names.length - 60) }
    const rows = shown.map(key => ({ key, group: tags.inputs.has(key) ? 'inputs' as const
      : tags.outputs.has(key) ? 'outputs' as const : 'internal' as const }))
    const order = [...new Set(rows.map(r => r.group))]
    rows.sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group))
    return { rows, more }
  }, [open, tags, query])
  useEffect(() => {
    if (!open) return
    setImage(controller.plcWatch)
    return setIntervalOnScreen(() => setImage(controller.plcWatch), 200)
  }, [controller, open])
  useLayoutEffect(() => {
    const field = input.current
    const menu = list.current
    if (!open || !field || !menu) return
    const panel = field.closest('.break-builder')
    const win = field.ownerDocument.defaultView!
    const place = () => {
      const rect = field.getBoundingClientRect()
      const below = win.innerHeight - rect.bottom - 12
      const above = rect.top - 12
      const down = below >= 220 || below >= above
      menu.style.width = rect.width + 'px'
      menu.style.maxHeight = Math.max(0, Math.min(220, down ? below : above)) + 'px'
      menu.style.left = rect.left + 'px'
      menu.style.top = (down ? rect.bottom + 4 : rect.top - menu.offsetHeight - 4) + 'px'
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(menu)
    if (panel) observer.observe(panel)
    panel?.addEventListener('scroll', place)
    win.addEventListener('resize', place)
    return () => {
      observer.disconnect()
      panel?.removeEventListener('scroll', place)
      win.removeEventListener('resize', place)
    }
  }, [open])
  useEffect(() => {
    list.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' })
  }, [active, rows])
  function choose(key: string) {
    change(key)
    setOpen(false)
  }
  return <div className="break-picker">
    <input ref={input} role="combobox" autoComplete="off" spellCheck={false} aria-label={t(M.key)} placeholder={t(M.search)}
      aria-autocomplete="list" aria-expanded={open} aria-controls={open ? id : undefined}
      aria-activedescendant={open && rows[active] ? id + '-' + active : undefined}
      value={value} onFocus={() => { setOpen(true); setActive(0) }} onClick={() => setOpen(true)}
      onBlur={() => setOpen(false)}
      onChange={e => { change(e.target.value); setOpen(true); setActive(0) }}
      onKeyDown={e => {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault()
          setOpen(true)
          if (open && rows.length) setActive((active + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length)
        } else if (open && e.key === 'Enter' && rows[active]) {
          e.preventDefault()
          choose(rows[active].key)
        } else if (open && e.key === 'Escape') {
          e.stopPropagation()
          e.preventDefault()
          setOpen(false)
        }
      }} />
    {open && <div ref={list} className="break-list" id={id} role="listbox" onMouseDown={e => e.preventDefault()}>
      {!rows.length && <p>{t(tags ? M.none : M.loading)}</p>}
      {rows.map(({ key, group }, i) => {
        const at = key.toLowerCase().indexOf(query)
        const v = image && watchHas(image, key) ? image[key] : undefined
        const devices = [...(owners.get(key) ?? [])].join(', ')
        return <div key={key}>
          {rows[i - 1]?.group !== group && <h4>{t(M[group])}</h4>}
          <div role="option" id={id + '-' + i} aria-selected={active === i} onClick={() => choose(key)}>
            <span title={key}>{query ? <>{key.slice(0, at)}<mark>{key.slice(at, at + query.length)}</mark>{key.slice(at + query.length)}</> : key}
              {devices && <small title={devices}>{devices}</small>}
            </span>
            <small>{tags?.type(key)}</small>
            {v !== undefined && <code>{typeof v === 'boolean' ? String(v).toUpperCase() : String(v)}</code>}
          </div>
        </div>
      })}
      {more > 0 && <p>{t(M.more, { count: more })}</p>}
    </div>}
  </div>
}
