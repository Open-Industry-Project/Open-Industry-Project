// PLCopen TC6 XML importer: thin wrapper over engine/plc-exchange.
import { parseXml as parseXmlAs, type XmlNode } from '../../core/xml'
import { callExchange } from './exchangeHost.js'
import type { ImportResult } from './importText'

/** Parse a PLCopen document into its root element. */
export const parseXml = (src: string): XmlNode => parseXmlAs(src, 'PLCopen import')

/** Read a PLCopen TC6 XML project into a program this engine can run. */
export function importPlcopenXml(xml: string): ImportResult {
  const r = callExchange<ImportResult>(11, xml)
  return {
    source: r.source,
    notes: r.notes,
    scanMs: r.scanMs,
    ...(r.feedbackOrders?.length ? { feedbackOrders: r.feedbackOrders } : {}),
  }
}
