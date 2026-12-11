// A program compiled outside the app, as a project keeps it: the module's bytes and its manifest
// (docs/controller-module.md). It is part of the
// program document, beside the program text, and runs in place of that text (plc/moduleProgram.ts). This file knows its
// storage only: what is in it is the PLC engine's to read.
//
// In memory and in every document that is one JSON text, the bytes are base64 in `data`. In a folder they are a file
// named by their hash, as a part's assets are (core/parts/partAssets.ts), and project.json names both:
//
//   plc/assets/<sha256>.wasm
//   plc/module.json
//   project.json    "module": { "name": ..., "file": "plc/assets/<sha256>.wasm", "manifest": "plc/module.json" }
//
// A project holding one is format 8 or later (core/project/project.ts PROJECT_VERSION), so a build from before modules
// refuses it by its version rather than open it with no program.

import { assetFileName, base64ToBytes, bytesToBase64 } from '../parts/partAssets'
import { sha256HexOfBytes } from '../sha256'

export interface ProjectModule {
  /** what to call it: the file it came from */
  name: string
  /** SHA-256 of the module's bytes */
  sha256: string
  /** the module's bytes, as base64 */
  data: string
  /** its manifest, as JSON */
  manifest: Record<string, unknown>
}

export const MODULE_MANIFEST_FILE = 'plc/module.json'
const MODULE_FILE = /^plc\/assets\/[0-9a-f]{64}\.wasm$/
/** past this a module is refused: it would be copied through every save, room and undo step */
export const MAX_MODULE_FILE_BYTES = 16 * 1024 * 1024
const MAX_NAME = 200

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** A module made from its two files. */
export function projectModule(name: string, wasm: Uint8Array, manifest: Record<string, unknown>): ProjectModule {
  return { name: name.slice(0, MAX_NAME), sha256: sha256HexOfBytes(wasm), data: bytesToBase64(wasm), manifest }
}

// the bytes of a module whose hash was checked, and what identifies it, worked out once
const checked = new WeakMap<ProjectModule, { bytes: Uint8Array<ArrayBuffer>; key: string | null }>()

/** An untrusted `module` field, checked whole. A module that is not what it says it is refuses the document: a dropped
 *  one would run the program text in its place. */
export function validateProjectModule(raw: unknown, at = 'module'): { ok: true; module: ProjectModule | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, module: undefined }
  const bad = (what: string): { ok: false; error: string } => ({ ok: false, error: `${at} ${what}` })
  if (!isRecord(raw) || typeof raw.data !== 'string' || !isRecord(raw.manifest)) return bad('must hold a compiled program and its manifest')
  const bytes = base64ToBytes(raw.data)
  if (bytes === null || bytes.length === 0) return bad('data is not base64')
  if (bytes.length > MAX_MODULE_FILE_BYTES) return bad(`is larger than ${MAX_MODULE_FILE_BYTES / 1048576} MB`)
  const sha256 = sha256HexOfBytes(bytes)
  if (raw.sha256 !== sha256) return bad('does not match its sha256')
  const module: ProjectModule = { name: typeof raw.name === 'string' && raw.name !== '' ? raw.name.slice(0, MAX_NAME) : 'program', sha256, data: raw.data, manifest: raw.manifest }
  checked.set(module, { bytes: bytes as Uint8Array<ArrayBuffer>, key: null })
  return { ok: true, module }
}

function known(m: ProjectModule): { bytes: Uint8Array<ArrayBuffer>; key: string | null } {
  let k = checked.get(m)
  if (!k) checked.set(m, (k = { bytes: (base64ToBytes(m.data) ?? new Uint8Array(0)) as Uint8Array<ArrayBuffer>, key: null }))
  return k
}

/** The module's bytes. */
export const moduleBytes = (m: ProjectModule): Uint8Array<ArrayBuffer> => known(m).bytes

/**
 * What identifies a module: the hash of what is in it, worked out from its bytes and its manifest and never read from
 * a field, since consent is given to it. The manifest is in it because it decides what the parts are wired to.
 */
export function moduleKey(m: ProjectModule): string {
  const k = known(m)
  return (k.key ??= sha256HexOfBytes(new TextEncoder().encode(`${sha256HexOfBytes(k.bytes)}\n${JSON.stringify(m.manifest)}`)))
}

export const sameModule = (a: ProjectModule | null, b: ProjectModule | null): boolean => a === b || (a !== null && b !== null && a.name === b.name && moduleKey(a) === moduleKey(b))

/** A module as folder files, and what project.json says of it. */
export function moduleFolderFiles(m: ProjectModule): { files: { path: string; contents: string | Uint8Array }[]; entry: Record<string, string> } {
  const bytes = moduleBytes(m)
  // (the name is the hash of the bytes; the extension is this format's own)
  const file = `plc/assets/${assetFileName(bytes, '').replace(/\.bin$/, '.wasm')}`
  return {
    files: [
      { path: file, contents: bytes },
      { path: MODULE_MANIFEST_FILE, contents: JSON.stringify(m.manifest, null, 1) + '\n' },
    ],
    entry: { name: m.name, file, manifest: MODULE_MANIFEST_FILE },
  }
}

/** The document's `module` from a project.json entry, read through `read`. */
export function moduleFromFolder(entry: unknown, read: (path: string) => string | Uint8Array | undefined): { module: unknown } | { error: string } {
  if (!isRecord(entry) || typeof entry.file !== 'string' || typeof entry.manifest !== 'string') return { error: 'module must name a "file" and its "manifest"' }
  const path = entry.file.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!MODULE_FILE.test(path)) return { error: `module: "${entry.file}" is not a module file path (plc/assets/<sha256>.wasm)` }
  const bytes = read(path)
  if (!(bytes instanceof Uint8Array)) return { error: `module: file "${entry.file}" not found in the folder` }
  const sha256 = sha256HexOfBytes(bytes)
  if (!path.endsWith(`/${sha256}.wasm`)) return { error: `module: "${entry.file}" does not match its contents (its name is the SHA-256 of its bytes)` }
  const text = read(entry.manifest.replace(/\\/g, '/').replace(/^\.\//, ''))
  if (typeof text !== 'string') return { error: `module: file "${entry.manifest}" not found in the folder` }
  try {
    return { module: { name: entry.name, sha256, data: bytesToBase64(bytes), manifest: JSON.parse(text) as unknown } }
  } catch {
    return { error: `module: file "${entry.manifest}" is not valid JSON` }
  }
}

/** A room's module this browser has not been allowed to run, or whose bytes are not here yet. Only what names it: the
 *  bytes stay with the room (collab/bridge.ts), so nothing here can run them. */
export interface HeldModule {
  name: string
  /** what a yes is given to (projectModule.ts moduleKey); null while its bytes are still arriving */
  key: string | null
  /** why it can never run here, when the room's copy does not read */
  error?: string
}
