// Tags as a tag editor makes them: a name, a data type, a scope, and whether the tag is an input, output, or internal.
// Implemented in engine/plc-compiler/src/query/tags.rs.

import type { Controller } from '../core/controller'
import type { TagRename } from './controllerEdits'
import { controllerCompiler } from './controllerCompiler'
import { cachedSourceReader } from './sourceCache'
import { SCALAR_TYPES, USER_FB_TYPES, type Token, type VarSection } from './types'

export type TagScope = { kind: 'controller' } | { kind: 'pou'; name: string }

export interface TagScopeOption {
  scope: TagScope
  /** what to show: `Controller`, or the POU's name */
  label: string
  kind: 'controller' | 'program' | 'functionBlock' | 'function'
}

export interface NewTag {
  name: string
  /** the type as it will be written: `BOOL`, `DINT`, `TON`, `STRING[20]`, a user type's name... */
  type: string
  section: VarSection
  /** written as a comment after the declaration; blank for none */
  description?: string
}

/** One declared tag, as an organizer lists it. */
export interface TagRow {
  name: string
  /** the type as written, e.g. `BOOL`, `DINT`, `TON`, `STRING[20]`, `ARRAY [1..4] OF INT` */
  type: string
  section: VarSection
  scope: TagScope
  description: string
  /** the starting value as written after `:=`, or '' */
  init: string
  /** declared in a CONSTANT block */
  constant: boolean
  /** its direct address (`%IX100.0`) when it is located */
  location?: string
  /** where the declaration line begins, for revealing it in the text */
  offset: number
}

/** What a tag is edited to: every field the tag dialog holds. */
export interface TagEdit {
  name: string
  type: string
  section: VarSection
  description: string
}

/** A tag rename as the program's text takes it: the text with the rename in it, or why it cannot be done. */
export type TagRenameEdit = { source: string; error: null } | { source: null; error: string }

/** Every tag the program declares, controller scope first, then each POU's, in source order.
 *  Worked out once per text and shared: read it, never write to it. */
export const listTags: (source: string) => readonly TagRow[] = cachedSourceReader<readonly TagRow[]>(source =>
  Object.freeze(controllerCompiler()?.queryJson<TagRow[]>(5, source, { kind: 'list' }) ?? []),
)

/** What a declaration pane over each ladder section needs: the POU, its kind, and its declarations. */
export function sectionDeclarations(source: string): { pou: string; kind: 'top' | 'program' | 'block'; rows: TagRow[] }[] {
  return controllerCompiler()?.queryJson<{ pou: string; kind: 'top' | 'program' | 'block'; rows: TagRow[] }[]>(5, source, { kind: 'sectionDecls' }) ?? []
}

/** The scope a POU's name stands for ('' is the code outside every POU, whose variables are the controller's tags). */
export const scopeOfPou = (pou: string): TagScope => (pou === '' ? { kind: 'controller' } : { kind: 'pou', name: pou })

/** `source` with tag `name` of `scope` changed to `next` - the tag dialog's Save on an existing tag. */
export function editTag(source: string, scope: TagScope, name: string, next: TagEdit): TagRenameEdit {
  return controllerCompiler()?.queryJson<TagRenameEdit>(5, source, { kind: 'edit', scope, name, next }) ?? { source, error: null }
}

/** `source` without the declaration of `name` in `scope`. */
export function deleteTag(source: string, scope: TagScope, name: string): string {
  return controllerCompiler()?.queryJson<{ source: string }>(5, source, { kind: 'delete', scope, name })?.source ?? source
}

/** `source` with tag `from` of `scope` renamed `to`: every spelling that means that tag, and nothing else. */
export function renameTag(source: string, scope: TagScope, from: string, to: string): TagRenameEdit {
  return controllerCompiler()?.queryJson<TagRenameEdit>(5, source, { kind: 'rename', scope, from, to }) ?? {
    source: null,
    error: 'The program does not compile as far as its declarations, so a rename cannot tell this tag from other names yet. Fix that first.',
  }
}

/** Where the name at `offset` is declared: the offset of the declaration's name, or null. */
export function definitionAt(source: string, offset: number): number | null {
  return controllerCompiler()?.queryJson<number | null>(5, source, { kind: 'definitionAt', offset }) ?? null
}

/** The scene's names for tag `from` of `scope` and what they become when it is renamed `to`. */
export function tagRenamesForScene(source: string, scope: TagScope, from: string, to: string, controller: Controller | null): TagRename[] {
  if (from === to) return []
  if (scope.kind === 'controller') return [{ from, to }]
  return controllerCompiler()?.queryJson<TagRename[]>(5, source, {
    kind: 'renamesForScene',
    scope,
    from,
    to,
    ...(controller ? { controllerPrograms: controller.programs.map((p) => ({ name: p.name, type: p.type })) } : {}),
  }) ?? []
}

/** Where a tag can live: the controller, then every PROGRAM, FUNCTION_BLOCK and FUNCTION the program declares. */
export function tagScopes(source: string): TagScopeOption[] {
  return controllerCompiler()?.queryJson<TagScopeOption[]>(5, source, { kind: 'scopes' }) ?? [
    { scope: { kind: 'controller' }, label: 'Controller', kind: 'controller' },
  ]
}

/** The data types a tag can be, grouped for a picker. */
export function tagTypeOptions(source: string): { group: string; types: string[] }[] {
  return controllerCompiler()?.queryJson<{ group: string; types: string[] }[]>(5, source, { kind: 'typeOptions' }) ?? [
    { group: 'Elementary', types: [...SCALAR_TYPES] as string[] },
    { group: 'Timers, counters, edges (IEC blocks)', types: [...USER_FB_TYPES] as string[] },
  ]
}

/** Why `name` cannot be a new tag in `scope`, in a sentence to show, or `null` if it can. */
export function tagNameError(source: string, scope: TagScope, name: string): string | null {
  return controllerCompiler()?.queryJson<{ error: string | null }>(5, source, { kind: 'nameError', scope, name })?.error ?? null
}

/** `source` with `name : type;` declared where the POU's statements begin (`declEnd`). */
export function declareAt(source: string, _toks: readonly Token[], declEnd: number, tag: NewTag): string {
  return controllerCompiler()?.queryJson<{ source: string }>(5, source, { kind: 'declareAt', declEnd, tag })?.source ?? source
}

/** `source` with `tag` declared in `scope`. Unchanged when the scope does not exist or the program does not parse. */
export function declareTagIn(source: string, scope: TagScope, tag: NewTag): string {
  return controllerCompiler()?.queryJson<{ source: string }>(5, source, { kind: 'declareIn', scope, tag })?.source ?? source
}
