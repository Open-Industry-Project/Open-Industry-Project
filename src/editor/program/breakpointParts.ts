import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { conditionKeys } from '../../core/flow/conditions'
import type { BreakpointHit } from '../../core/flow/flowFacts'
import type { PartInstance } from '../../core/types'
import { registryRevision } from '../../core/parts/partRegistry'
import { deviceTags } from '../../plc/bindings'
import type { EditorController } from '../controller'
import type { EditorState } from '../store/store'
import { surfaceFor } from './programWorkerClient'

const connections = new WeakMap<PartInstance, { revision: number; tags: string[] }>()
function wired(parts: readonly PartInstance[], keys: string[], aliases: ReadonlyMap<string, string>) {
  if (!keys.length) return []
  const matches = new Set(keys.map(key => key.toUpperCase()))
  for (const key of keys) matches.add(key.replace(/\.\d+$/, '').toUpperCase())
  for (const [bare, name] of aliases) if (matches.has(name.toUpperCase())) matches.add(bare.toUpperCase())
  const revision = registryRevision()
  const ids: string[] = []
  for (const part of parts) {
    if (part.type !== 'part') continue
    let cached = connections.get(part)
    if (!cached || cached.revision !== revision) {
      const d = deviceTags([part])[0]
      cached = { revision, tags: d?.enabled ? d.fields.map(f => f.value.toUpperCase()) : [] }
      connections.set(part, cached)
    }
    if (cached.tags.some(key => matches.has(key))) ids.push(part.id)
  }
  return ids
}

export function hitParts(hit: BreakpointHit, parts: readonly PartInstance[], aliases: ReadonlyMap<string, string>) {
  if (hit.kind === 'condition') return wired(parts, conditionKeys(hit.rule.test), aliases)
  if (hit.kind === 'variable') return wired(parts, [hit.variable], aliases)
  return hit.part && parts.some(p => p.id === hit.part) ? [hit.part] : []
}

const empty = new Map<string, string>()
export function useBreakpointParts(controller: EditorController | null | undefined, state: EditorState) {
  const log = controller?.sim?.flowFacts
  const config = useSyncExternalStore(useCallback(fn => log?.subscribe(fn) ?? (() => {}), [log]), () => log?.breakpoints)
  const [aliases, setAliases] = useState(empty)
  const { stProgram: source, controller: table, stScanMs: scanMs, packageRev } = state
  const keys = useMemo(() => {
    if (!config || config.suspended) return []
    const names = config.conditions?.flatMap(r => r.disabled ? [] : conditionKeys(r.test)) ?? []
    if (config.variable && !config.variableDisabled) names.push(config.variable)
    return names
  }, [config])
  const needsAliases = !!keys.length
  useEffect(() => {
    if (!needsAliases) return
    let active = true
    void surfaceFor({ source, controller: table, scanMs }).then(surface => {
      if (active) setAliases(new Map(surface?.aliases))
    }).catch(() => { if (active) setAliases(empty) })
    return () => { active = false }
  }, [needsAliases, source, table, scanMs])
  const parts = state.scene.parts
  const live = controller?.plcAliases
  const ignored = log?.ignored
  return useMemo(() => {
    void packageRev
    void ignored
    const ids = new Set<string>()
    if (!log || !config || config.suspended) return ids
    const { repeats, zone, zones } = log.activeBreakpoints
    for (const r of repeats ?? []) if (r.part) ids.add(r.part)
    if (zone) ids.add(zone.part)
    for (const z of zones ?? []) ids.add(z.part)
    for (const id of wired(parts, keys, live?.size ? live : aliases)) ids.add(id)
    return ids
  }, [parts, packageRev, log, config, ignored, keys, live, aliases])
}
