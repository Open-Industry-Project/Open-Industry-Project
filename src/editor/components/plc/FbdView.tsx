import { useId, useMemo, useState, type ReactElement } from 'react'
import { defineMessages, t } from '../../../core/i18n'
import type { FbdBlock, FbdPin, FbdSection } from '../../../plc/fbd/fbd'
import { ladderCatalog, type CatalogEntry, type CatalogPin } from '../../../plc/ladder/ladderCatalog'
import { freshInstanceName } from '../../../plc/ladder/ladderRungs'
import { checkDiagramFragment } from '../../../plc/diagrams'
import { listTags, scopeOfPou, tagNameError } from '../../../plc/tags'
import { DiagramForm } from './DiagramForm'
import type { DiagramProps } from './DiagramView'
import { boxText, removeElement, swap, wire, writeBox } from './diagramEdits'
import { fmt } from './ladderWatch'

const M = defineMessages('fbdView', {
  block: 'Block',
  add: '+ Block',
  operation: 'Operation',
  instance: 'Instance',
  inputs: 'Inputs',
  outputs: 'Outputs',
  earlier: 'Run this block earlier',
  later: 'Run this block later',
  connect: 'Click an output, then an input to connect them.',
  select: 'Choose an input for {name}.',
  cancel: 'Cancel',
  output: 'Connect {name} to an input',
  instanceHint: 'A new instance name declares a local variable for this block.',
  empty: 'Add a block to begin. Declare the variables it reads and writes in Variables.',
  conflict: 'The instance needs type {type}.',
  previous: 'This input reads the previous scan’s output. The live value shows the latest result.',
  feedback: 'Dashed wires carry the previous scan’s output.',
  invalid: 'Enter one value per pin.',
  unsupported: 'Open the text to change this operation, or choose another block.',
})

type Props = DiagramProps & { diagram: FbdSection }
const key = (name: string): string => name.toUpperCase()
const nameOf = (pin: { name: string }): string => key(pin.name)

function Fields({ entry, old, ...props }: Props & { entry: CatalogEntry; old?: FbdBlock; close: () => void; choose: ReactElement }): ReactElement {
  const { rows, source, diagram, edit, close } = props
  const id = useId()
  const sameType = old && nameOf(old) === nameOf(entry)
  const [instance, setInstance] = useState(() => sameType && old.instance ? old.instance : freshInstanceName(source, entry.name))
  const fb = entry.kind === 'block'
  const existing = rows.find((r) => nameOf(r) === key(instance)) ??
    listTags(source).find((r) => r.scope.kind === 'controller' && nameOf(r) === key(instance))
  const problem = !fb || !instance ? null : existing
    ? key(existing.type) === nameOf(entry) ? null : t(M.conflict, { type: entry.name })
    : tagNameError(source, scopeOfPou(diagram.pou), instance)
  const [error, setError] = useState('')
  const values = (pins: readonly CatalogPin[], previous: FbdPin[] = []) =>
    pins.map((pin) => previous.find((p) => nameOf(p) === nameOf(pin))?.text ?? '')
  const [ins, setIns] = useState(() => values(entry.inputs, old?.inputs))
  const [outs, setOuts] = useState(() => values(entry.outputs, old?.outputs))
  const submit = (): void => {
    for (const v of [...ins, ...outs]) {
      const check = checkDiagramFragment(v, 'fbdPin')
      if (!check.ok) {
        setError(check.hasSemi ? t(M.invalid) : (check.message ?? t(M.invalid)))
        return
      }
    }
    const text = boxText(entry, instance, ins.map((v) => v.trim()), outs.map((v) => v.trim()))
    const declare = fb && !existing ? { name: instance, type: entry.name } : undefined
    if (edit(writeBox(source, diagram, old, text, declare))) close()
  }
  const pins = (side: 'inputs' | 'outputs', list: readonly CatalogPin[], values: string[], update: (values: string[]) => void) =>
    list.length > 0 && <fieldset>
      <legend>{t(M[side])}</legend>
      {list.map((p, i) => <label key={p.name}>
        <span>{p.name} <small className="ld-dim">{p.type}</small></span>
        <input required={!fb && (side === 'inputs' || i === 0)} value={values[i]} list={id} data-testid={`fbd-${side}-${p.name}`} spellCheck={false}
          onChange={(e) => { update(values.map((v, j) => j === i ? e.target.value : v)); setError('') }} />
      </label>)}
    </fieldset>
  return (
    <DiagramForm title={t(M.block)} submit={submit} problem={problem ?? error} cancel={close}
      remove={old ? () => edit(removeElement(source, old)) : undefined}>
      {props.choose}
      {fb && <label>{t(M.instance)}
        <input title={t(M.instanceHint)} required pattern="[a-zA-Z_][a-zA-Z0-9_]*" list={id} value={instance}
          onChange={(e) => setInstance(e.target.value)} spellCheck={false} />
      </label>}
      <div className="diagram-pins wide">
        {pins('inputs', entry.inputs, ins, setIns)}
        {pins('outputs', entry.outputs, outs, setOuts)}
      </div>
      <datalist id={id}>{rows.map((r) => <option key={r.name} value={r.name}>{r.type}</option>)}</datalist>
    </DiagramForm>
  )
}

function Properties({ catalog, old, close, ...props }: Props & { catalog: CatalogEntry[]; old?: FbdBlock; close: () => void }): ReactElement {
  const [operation, choose] = useState(old ? nameOf(old) : 'MOVE')
  const entry = catalog.find((e) => nameOf(e) === operation)
  const selector = <label className={entry?.kind === 'block' ? undefined : 'wide'}>{t(M.operation)}
    <select value={operation} data-testid="fbd-operation" onChange={(e) => choose(e.target.value)}>
      {!entry && <option value={operation}>{operation}</option>}
      {catalog.map((e) => <option key={e.name} value={nameOf(e)}>{e.name}</option>)}
    </select>
  </label>
  if (!entry) return <DiagramForm title={t(M.block)} problem={t(M.unsupported)} submit={close} cancel={close}
    remove={old ? () => props.edit(removeElement(props.source, old)) : undefined}>{selector}</DiagramForm>
  // Existing calls can carry extra pins (e.g. MAX with IN3) beyond the catalog's minimum.
  const complete = (pins: readonly CatalogPin[], previous: readonly FbdPin[]): CatalogPin[] => [
    ...pins, ...previous.filter((p) => !pins.some((q) => nameOf(q) === nameOf(p))).map(({ name }) => ({ name, type: '', bool: false })),
  ]
  const current = old && nameOf(old) === operation
    ? { ...entry, inputs: complete(entry.inputs, old.inputs), outputs: complete(entry.outputs, old.outputs) }
    : entry
  return <Fields key={operation} {...props} old={old} close={close} entry={current} choose={selector} />
}

interface Terminal { text: string; name: string }
interface Producer { index: number; source: number; below: number }
interface Route extends Producer { target: number; text: string; lane: number; previous: boolean }

/** Each read sees the last preceding write. A read before the first write is a previous-scan value. */
function layout(diagram: FbdSection, catalog: CatalogEntry[]) {
  let top = 12
  const types = new Map(catalog.map((e) => [nameOf(e), e]))
  const routes: Route[] = []
  const producers = new Map<string, Producer>()
  const rows = diagram.blocks.map((box, index) => {
    const y = top
    const start = top + 42
    const outputs: Terminal[] = [...box.outputs]
    const pins = box.instance ? types.get(nameOf(box))?.outputs ?? [] : []
    for (const pin of pins) if (!outputs.some((p) => nameOf(p) === nameOf(pin))) {
      outputs.push({ text: `${box.instance}.${pin.name}`, name: pin.name })
    }
    const height = 30 + Math.max(box.inputs.length, outputs.length, 1) * 24
    const publish = () => outputs.forEach((pin, i) => {
      const producer = { index, source: start + i * 24, below: y + height + 6 + i * 5 }
      producers.set(key(pin.text), producer)
      if (box.instance) producers.set(key(`${box.instance}.${pin.name}`), producer)
    })
    // Start the diagram with the final writers from the preceding scan.
    publish()
    top += height + 14 + outputs.length * 5
    return { box, outputs, top: y, height, publish }
  })
  const boxes = rows.map(({ publish, ...row }, index) => {
    const inputs = row.box.inputs.map((pin, i) => {
      const producer = producers.get(key(pin.text))
      const previous = !!producer && producer.index >= index
      if (producer) routes.push({ ...producer, target: row.top + 42 + i * 24, text: pin.text, lane: routes.length % 6, previous })
      return { pin, previous }
    })
    publish()
    return { ...row, inputs }
  })
  return { boxes, routes, feedback: routes.some((r) => r.previous), height: top }
}

export function FbdView(props: Props): ReactElement {
  const { diagram, readOnly, source, edit, read } = props
  const catalog = useMemo(() => ladderCatalog(source, diagram.pou), [source, diagram.pou])
  const drawing = useMemo(() => layout(diagram, catalog), [diagram, catalog])
  const [draft, setDraft] = useState<{ diagram: FbdSection; old?: FbdBlock; output?: string } | null>(null)
  const selection = draft?.diagram === diagram ? draft : null
  const output = selection?.output
  const open = (old?: FbdBlock): void => setDraft({ diagram, old })
  const valueOf = (text: string) => {
    const inverse = /^NOT\s+([\w.]+)$/i.exec(text)
    const value = read(inverse?.[1] ?? text)
    return inverse && typeof value === 'boolean' ? !value : value
  }
  const terminal = (pin: Terminal, outputSide: boolean, click: () => void, previous = false): ReactElement => {
    const value = valueOf(pin.text)
    const on = value === true
    const title = outputSide ? t(M.output, { name: pin.text }) : previous ? t(M.previous) : pin.text
    return <button type="button" className={`fbd-terminal${on ? ' on' : ''}${previous ? ' feedback' : ''}`} key={pin.name}
      data-testid={outputSide ? 'fbd-output' : 'fbd-input'} title={title} disabled={readOnly} onClick={click}
      aria-pressed={outputSide ? output === pin.text : undefined}>
      <span className="fbd-value"><code>{pin.text}</code>{value !== undefined && <b>{fmt(value)}</b>}</span>
      <span className="fbd-lead" />
      <span className="fbd-pin">{pin.name}</span>
    </button>
  }
  return <>
    {(!readOnly || drawing.feedback) && <div className="diagram-tools">
      {!readOnly && <button type="button" className="ld-btn" data-testid="fbd-add-block" onClick={() => open()}>{t(M.add)}</button>}
      {!readOnly && <span className="ld-dim">{output ? t(M.select, { name: output }) : t(M.connect)}</span>}
      {output && <button className="ld-btn" type="button" onClick={() => setDraft(null)}>{t(M.cancel)}</button>}
      {drawing.feedback && <span className="ld-dim">{t(M.feedback)}</span>}
    </div>}
    {selection && !output && !readOnly && <Properties key={selection.old?.start ?? -1} {...props} catalog={catalog} old={selection.old} close={() => setDraft(null)} />}
    <div className="ld-scroll diagram-grid">
      {drawing.boxes.length === 0 && <div className="ld-pad">{t(M.empty)}</div>}
      <div className="fbd-chart" style={{ height: drawing.height }}>
        <svg width={504} height={drawing.height} aria-hidden="true">
          {drawing.routes.map(({ source: start, below, target, text, lane, previous }, i) => {
            const gap = 8 + lane * 5
            const style = `${previous ? 'feedback' : 'forward'}${valueOf(text) === true ? ' on' : ''}`
            return <path key={i} d={`M464 ${start} h${gap} V${below} H${40 - gap} V${target} H40 m-5 -4 l5 4 -5 4`} className={style} />
          })}
        </svg>
        {drawing.boxes.map(({ box, inputs, outputs, top, height }, i) => {
          const before = diagram.blocks[i - 1]
          const after = diagram.blocks[i + 1]
          return <div key={box.start} className="fbd-row" data-testid="fbd-block" style={{ top, height }}>
            <div className="fbd-body">
              <button type="button" className="fbd-title" disabled={readOnly} title={box.text} onClick={() => open(box)}>
                <small>{i + 1}</small><strong>{box.name}</strong><span>{box.instance}</span>
              </button>
            </div>
            {!readOnly && <div className="fbd-order">
              <button type="button" className="ld-btn" title={t(M.earlier)} disabled={!before} onClick={() => before && edit(swap(source, before, box))}>↑</button>
              <button type="button" className="ld-btn" title={t(M.later)} disabled={!after} onClick={() => after && edit(swap(source, after, box))}>↓</button>
            </div>}
            {box.comment && <span className="fbd-comment" title={box.comment}>{box.comment}</span>}
            <div className="fbd-inputs">
              {inputs.map(({ pin, previous }) => terminal(pin, false, () => {
                if (!output) open(box)
                else if (edit(wire(source, pin, output))) setDraft(null)
              }, previous))}
            </div>
            <div className="fbd-outputs">
              {outputs.map((pin) => terminal(pin, true, () => setDraft(output === pin.text ? null : { diagram, output: pin.text })))}
            </div>
          </div>
        })}
      </div>
    </div>
  </>
}
