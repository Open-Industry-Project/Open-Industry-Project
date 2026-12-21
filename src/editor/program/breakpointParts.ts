import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { conditionKeys } from '../../core/flow/conditions'
import type { BreakpointHit } from '../../core/flow/flowFacts'
import type { PartInstance } from '../../core/types'
import { registryRevision } from '../../core/parts/partRegistry'
import { portContains } from '../../core/parts/tagPort'
import { arrayAliasTarget, arrayPort } from '../../plc/arrayPorts'
import { deviceTags } from '../../plc/bindings'
import { Aliases } from '../../plc/link/plcAliases'
import type { ProgramSurface } from '../../plc/programSurface'
import type { EditorController } from '../controller'
import type { EditorState } from '../store/store'
import { surfaceFor } from './programWorkerClient'

const connections = new WeakMap<PartInstance, { revision: number; tags: Map<string, number> }>()

// A part can bind a scalar directly to Eye[4], or bind a whole bank to Eye.
function baseOf(tag: string) {
  const i = tag.lastIndexOf('[')
  if (i > 0 && tag.endsWith(']')) return tag.slice(0, i)
}

export function breakpointOwners(parts: readonly PartInstance[], binding: (tag: string, length?: number) => string | undefined) {
  type Use = { order: number; name: string; length?: number }
  const byTag = new Map<string, Use[]>()
  for (const [order, device] of deviceTags(parts).entries()) {
    if (!device.enabled) continue
    for (const field of device.fields) {
      if (!field.value) continue
      const key = binding(field.value, field.length)
      if (!key) continue
      const uses = byTag.get(key) ?? []
      uses.push({ order, name: device.name || device.id, length: field.length })
      byTag.set(key, uses)
    }
  }
  return (key: string) => {
    const uses = [...(byTag.get(key) ?? [])]
    const word = key.replace(/\.\d+$/, '')
    if (word !== key) for (const use of byTag.get(word) ?? []) uses.push(use)
    const base = baseOf(word)
    if (base) for (const use of byTag.get(base) ?? []) {
      if (portContains(base, use.length, word)) uses.push(use)
    }
    return [...new Set(uses.sort((a, b) => a.order - b.order).map(u => u.name))].join(', ')
  }
}

export function wired(parts: readonly PartInstance[], keys: string[], aliases?: ReadonlyMap<string, string>, surface?: ProgramSurface | null) {
  if (!keys.length) return []
  const matches = new Set<string>()
  for (const key of keys) {
    const word = key.replace(/\.\d+$/, '')
    matches.add(key.toUpperCase())
    matches.add(word.toUpperCase())
    if (aliases instanceof Aliases) {
      const bare = aliases.barePort(word)
      if (bare) matches.add(bare.toUpperCase())
    } else {
      const port = arrayPort(surface?.arrayPorts, word)
      if (port?.alias) {
        const other = arrayAliasTarget(port, word) ?? port.alias + word.slice(port.name.length)
        matches.add(other.toUpperCase())
      }
    }
  }
  if (!(aliases instanceof Aliases)) {
    for (const [bare, name] of aliases?.size ? aliases : surface?.aliases ?? []) {
      if (matches.has(name.toUpperCase())) matches.add(bare.toUpperCase())
    }
  }
  const targets = Array.from(matches, tag => ({ tag, base: baseOf(tag) }))
  const revision = registryRevision()
  const ids: string[] = []
  for (const part of parts) {
    if (part.type !== 'part') continue
    let cached = connections.get(part)
    if (!cached || cached.revision !== revision) {
      const d = deviceTags([part])[0]
      const tags = new Map<string, number>()
      if (d?.enabled) for (const field of d.fields) {
        const name = field.value.toUpperCase()
        if (!name) continue
        tags.set(name, Math.max(tags.get(name) ?? 0, field.length ?? 0))
      }
      cached = { revision, tags }
      connections.set(part, cached)
    }
    const { tags } = cached
    if (targets.some(({ tag, base }) => tags.has(tag) || base && portContains(base, tags.get(base), tag))) ids.push(part.id)
  }
  return ids
}

export function hitParts(hit: BreakpointHit, parts: readonly PartInstance[], aliases: ReadonlyMap<string, string>) {
  if (hit.kind === 'condition') return wired(parts, conditionKeys(hit.rule.test), aliases)
  return hit.part && parts.some(p => p.id === hit.part) ? [hit.part] : []
}

export function useBreakpointParts(controller: EditorController | null | undefined, state: EditorState) {
  const log = controller?.sim?.flowFacts
  const config = useSyncExternalStore(useCallback(fn => log?.subscribe(fn) ?? (() => {}), [log]), () => log?.breakpoints)
  const [surface, setSurface] = useState<ProgramSurface | null>(null)
  const { stProgram: source, controller: table, stScanMs: scanMs, packageRev } = state
  const keys = useMemo(() => {
    if (!config || config.suspended) return []
    return config.conditions?.flatMap(r => r.disabled ? [] : conditionKeys(r.test)) ?? []
  }, [config])
  const needsAliases = !!keys.length
  useEffect(() => {
    if (!needsAliases) return
    let active = true
    void surfaceFor({ source, controller: table, scanMs }).then(surface => {
      if (active) setSurface(surface)
    }).catch(() => { if (active) setSurface(null) })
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
    const { repeats, zones } = log.activeBreakpoints
    for (const r of repeats ?? []) if (r.part) ids.add(r.part)
    for (const z of zones ?? []) ids.add(z.part)
    for (const id of wired(parts, keys, live, surface)) ids.add(id)
    return ids
  }, [parts, packageRev, log, config, ignored, keys, live, surface])
}
