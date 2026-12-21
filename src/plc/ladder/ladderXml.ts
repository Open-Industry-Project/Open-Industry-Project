// Ladder Diagram PLCopen TC6 XML reader/writer: thin wrapper over engine/plc-exchange.
import type { LdElement, LdSection } from './ladder'
import { callExchange, serializeXml } from '../exchange/exchangeHost.js'

/** Namespace for OIP-specific TC6 addData elements. */
export const OIP_XML = 'http://www.openindustryproject.org/plcopenxml'

/** The slice of an XML element this reader uses. */
export interface LdXmlNode {
  name: string
  attrs: Record<string, string>
  children: LdXmlNode[]
  text: string
}

function plainElem(el: LdElement): unknown {
  switch (el.kind) {
    case 'branch':
      return { kind: 'branch', paths: el.paths.map((p) => p.map(plainElem)) }
    case 'contact':
      return { kind: 'contact', mode: el.mode, operand: el.operand.text }
    case 'coil':
      return { kind: 'coil', mode: el.mode, operand: el.operand.text }
    case 'box':
      return {
        kind: 'box',
        head: el.head.text,
        func: el.func,
        pins: el.pins.map((p) => ({
          name: p.name,
          value: p.value ? p.value.text : null,
          out: p.out,
          inout: !!p.inout,
        })),
        resolved: el.resolved
          ? { type: el.resolved.type, input: el.resolved.input, output: el.resolved.output }
          : null,
      }
  }
}

/** The contents of an `<LD>` body for a POU whose whole body is `section` (LdSection.whole). */
export function ladderBodyXml(section: LdSection, indent: string): string {
  const rungs = section.rungs.map((r) => ({
    comment: r.comment ?? '',
    label: r.label?.name,
    exit: r.exit ? (r.exit.kind === 'jump' ? { kind: 'jump', label: r.exit.label } : { kind: 'return' }) : undefined,
    elements: r.elements.map(plainElem),
  }))
  return callExchange<{ text: string }>(15, '', { rungs, indent }).text
}

/** The rungs an `<LD>` body draws, as the text of a LADDER section, or null when refused. */
export function readLdBody(body: LdXmlNode, pou: string, note: (message: string) => void): string | null {
  const r = callExchange<{ text: string | null; notes: string[] }>(12, serializeXml(body), { pou })
  for (const m of r.notes) note(m)
  return r.text
}
