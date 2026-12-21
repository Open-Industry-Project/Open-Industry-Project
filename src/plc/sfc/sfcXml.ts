// PLCopen TC6 `<SFC>` reader/writer: thin wrapper over engine/plc-exchange.
import type { XmlNode } from '../../core/xml'
import { callExchange, serializeXml } from '../exchange/exchangeHost.js'
import type { SfcSection } from './sfc'

/** Named actions belong to the POU. Their associations belong to its graph. */
export function sfcActionsXml(section: SfcSection, indent: string): string {
  const actions = section.actions.map((a) => ({ name: a.name, body: a.body }))
  return callExchange<{ text: string }>(17, '', { actions, indent }).text
}

/** Write an SFC chart's `<SFC>` body XML. */
export function sfcBodyXml(section: SfcSection, indent: string): string {
  const plain = {
    steps: section.steps.map((s) => ({
      name: s.name,
      initial: s.initial,
      associations: s.associations.map((a) => ({
        name: a.name,
        qualifier: a.qualifier,
        ...(a.duration !== undefined ? { duration: a.duration } : {}),
      })),
    })),
    transitions: section.transitions.map((t) => ({
      sources: t.sources.map((e) => ({ name: e.name })),
      destinations: t.destinations.map((e) => ({ name: e.name })),
      guard: t.guard,
    })),
  }
  return callExchange<{ text: string }>(16, '', { section: plain, indent }).text
}

/** Read a PLCopen `<SFC>` body back into SFC source, or null when unsupported. */
export function readSfcBody(sfc: XmlNode, pou: XmlNode, note: (message: string) => void): string | null {
  const r = callExchange<{ text: string | null; notes: string[] }>(13, serializeXml(sfc), { ownerXml: serializeXml(pou) })
  for (const m of r.notes) note(m)
  return r.text
}
