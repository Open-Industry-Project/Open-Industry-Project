import { ioDirection, modbusClientFromTags, modbusServerFromTags, registerImagePointWhere, type TagSignal } from '../../core/io/externalIo'
import { partDisplayNames } from '../../core/parts/partDisplayName'
import type { SceneJSON } from '../../core/types'
import { locatedVariables } from '../../plc/locatedIndex'
import { assignIo, commsOn, importIoList, ioTargetFor, reportSummary, tagParams, tagValue, type IoEdit, type IoReport } from '../../plc/sceneIo'
import { addressProblem } from '../../plc/wiring'
import { pointWhere } from '../links/externalPlc'
import type { EditorStore } from '../store/store'
import { DEFAULT_EXTERNAL_PLC, type ExternalPlcSettings } from '../store/storePrefs'

export { assignIo, importIoList, ioTargetFor, reportSummary, type IoEdit, type IoReport }

/** A CSV cell: quoted only when it has to be, so the file stays readable in a text editor. */
function cell(v: string): string {
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v
}

/** Modbus carries addressed scalar fields. The full wiring report would expand every named array. */
function addressedFields(scene: SceneJSON) {
  const fields = new Map<string, TagSignal & { devices: string[] }>()
  let names: ReturnType<typeof partDisplayNames> | undefined
  for (const part of scene.parts) {
    if (!commsOn(part)) continue
    for (const p of tagParams(part)) {
      if (p.length || !p.dir) continue
      const v = tagValue(p.value)
      if (!v || !('address' in v) || addressProblem(v.address, p.dir, p.stType)) continue
      let field = fields.get(v.address)
      if (!field) {
        field = { name: v.address, devices: [] }
        fields.set(v.address, field)
      }
      // Match the wiring report. Ignore unspecified types and use null for conflicting declarations.
      if (p.stType) field.type = field.type === undefined || field.type === p.stType ? p.stType : null
      names ??= partDisplayNames(scene.parts)
      field.devices.push(`${names.get(part.id) ?? part.id}.${p.key}`)
    }
  }
  return fields
}

/**
 * The scene's I/O list as CSV: the document a controls engineer works from, and the one this app reads
 * back ({@link importIoList} takes its own output unchanged).
 *
 * It lists the points: the parts wired to an address. A part still wired to a program name has no point
 * yet, so it is not a row here; Assign I/O is what gives it one. `Tag` is what the program calls the
 * point, which is blank when the program declares nothing at that address: the address is what travels,
 * the name is a courtesy to whoever reads the file.
 */
export function ioListCsv(scene: SceneJSON, source: string, projectName = '', settings: ExternalPlcSettings = DEFAULT_EXTERNAL_PLC): string {
  const fields = addressedFields(scene)
  // The link resolves overlapping points in wiring report order.
  const tags = [...fields.values()].sort((a, b) => a.name.localeCompare(b.name))
  const points =
    settings.mode === 'poll'
      ? modbusClientFromTags({
          host: settings.plcHost, port: settings.plcPort, base: { input: settings.inputBase, output: settings.outputBase },
        }, tags).io.points.map((p) => ({ tag: p.tag, type: p.type, toPlc: p.area === 'holdingRegister', where: registerImagePointWhere(p) }))
      : modbusServerFromTags({ host: settings.network ? '0.0.0.0' : '127.0.0.1', port: settings.port }, tags)
          .io.points.map((p) => ({ tag: p.tag, type: p.type, toPlc: ioDirection(p.area) === 'toPlc', where: pointWhere(p) }))
  const located = points.length ? locatedVariables(source) : undefined
  const rows = points.map((p) =>
    [
      cell(located?.get(p.tag) ?? ''),
      cell(p.tag),
      cell(p.type ?? 'BOOL'),
      // the PLC's side of it: what the scene publishes is the PLC's input
      cell(p.toPlc ? 'PLC input' : 'PLC output'),
      cell(p.where),
      cell(fields.get(p.tag)!.devices.join(' + ')),
    ].join(','),
  )
  const head = projectName ? [`# I/O list - ${projectName.replace(/[\r\n]+/g, ' ')}`] : []
  const empty = rows.length === 0 ? ['# no part is wired to an I/O address yet: run Assign I/O to give the scene its points'] : []
  return [...head, 'Tag,Address,Type,Direction,Modbus point,Device', ...rows, ...empty].join('\n') + '\n'
}

/** Download the scene's I/O list. A pure export: nothing about the document changes. */
export function exportIoList(store: EditorStore): void {
  const s = store.getState()
  const name = (s.projectName || 'scene').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'scene'
  const url = URL.createObjectURL(new Blob([ioListCsv(s.scene, s.stProgram, s.projectName, s.externalPlc)], { type: 'text/csv' }))
  const a = document.createElement('a')
  a.href = url
  a.download = `${name}-io-list.csv`
  a.click()
  URL.revokeObjectURL(url)
}

/**
 * Commit an edit as one undo step, and say what it did in the PLC panel's report card, under the code it changed - the
 * card the program's other file operations report in (store.showStFileReport). It has no checklist: every point
 * listed is already assigned. What was left alone is the thing to act on, so it makes the card a warning.
 */
export function commitIoEdit(store: EditorStore, edit: IoEdit): void {
  const s = store.getState()
  if (edit.source !== s.stProgram || edit.scene) store.commitProgram(edit.report.headline, { source: edit.source }, edit.scene ? { scene: edit.scene } : undefined)
  const r = edit.report
  store.showStFileReport({
    headline: r.headline,
    detail: reportSummary(r),
    items: [...r.assigned.map((a) => `${a.address}  ${a.name}`), ...r.skipped.map((k) => (k.name ? `${k.name}: ${k.reason}` : k.reason))],
    tone: r.skipped.length > 0 ? 'warn' : 'ok',
    keepOnEdit: false,
    checklist: false,
  })
  store.revealPanel('st')
}

export function runIoAssignment(store: EditorStore): IoReport {
  const s = store.getState()
  const edit = assignIo(s.scene, s.stProgram, ioTargetFor(s.externalPlc))
  commitIoEdit(store, edit)
  return edit.report
}

export function runIoImport(store: EditorStore, text: string): IoReport {
  const s = store.getState()
  const edit = importIoList(s.scene, s.stProgram, text, ioTargetFor(s.externalPlc))
  commitIoEdit(store, edit)
  return edit.report
}

/** Ask for an I/O list file, then import it. Resolves false when the pick was cancelled. */
export function pickAndImportIoList(store: EditorStore): Promise<boolean> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.csv,.tsv,.txt,text/csv,text/plain'
    input.addEventListener('cancel', () => resolve(false))
    input.addEventListener('change', () => {
      const file = input.files?.[0]
      if (!file) return resolve(false)
      void file
        .text()
        .then((text) => {
          runIoImport(store, text)
          resolve(true)
        })
        .catch((e: unknown) => {
          console.warn('[oip] importing the I/O list failed', e)
          resolve(false)
        })
    })
    input.click()
  })
}
