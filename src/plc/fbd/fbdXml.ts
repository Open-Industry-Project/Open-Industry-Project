// PLCopen TC6 `<FBD>` reader/writer: thin wrapper over engine/plc-exchange.
import type { XmlNode } from '../../core/xml'
import { callExchange, serializeXml } from '../exchange/exchangeHost.js'
import type { FbdSection } from './fbd'

/** The contents of `<FBD>`. */
export function fbdBodyXml(section: FbdSection, indent: string): string {
  const blocks = section.blocks.map((b) => ({
    name: b.name,
    ...(b.instance ? { instance: b.instance } : {}),
    inputs: b.inputs.map((p) => ({ name: p.name, text: p.text, inout: !!p.inout })),
    outputs: b.outputs.map((p) => ({ name: p.name, text: p.text, inout: !!p.inout })),
    comment: b.comment ?? '',
  }))
  return callExchange<{ text: string }>(18, '', { blocks, indent }).text
}

/** Read a PLCopen `<FBD>` body back into FBD source, or null when unsupported. */
export function readFbdBody(
  fbd: XmlNode,
  pou: string,
  note: (message: string, review?: boolean) => void,
  owner?: XmlNode,
): string | null {
  const r = callExchange<{ text: string | null; notes: string[]; reviews: string[] }>(
    14,
    serializeXml(fbd),
    { pou, ...(owner ? { ownerXml: serializeXml(owner) } : {}) },
  )
  const reviewSet = new Set(r.reviews)
  for (const m of r.notes) note(m, reviewSet.has(m))
  return r.text
}
