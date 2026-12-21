// IEC 61131-3 ST text importer: thin wrapper over engine/plc-exchange.
import { callExchange } from './exchangeHost.js'

export interface ImportResult {
  /** the program, ready to load into the editor */
  source: string
  /**
   * What the file said that the subset has no place for, in the user's words. Empty means
   * the whole file crossed. A note is not a failure - the program still loads - it is the
   * list of things to look at before trusting the simulation.
   */
  notes: string[]
  /** Proposed scan orders to review before replacing the editor's current program. */
  feedbackOrders?: string[]
  /** the TASK period from a single-program CONFIGURATION, in ms, so the editor can offer to adopt
   *  it. Null for a controller, whose tasks keep their own intervals. */
  scanMs: number | null
}

/** Bring a spec-legal IEC file in: a controller as written, a single program peeled down to the implicit form. */
export function importIecText(text: string): ImportResult {
  const r = callExchange<ImportResult>(10, text)
  return {
    source: r.source,
    notes: r.notes,
    scanMs: r.scanMs,
    ...(r.feedbackOrders?.length ? { feedbackOrders: r.feedbackOrders } : {}),
  }
}
