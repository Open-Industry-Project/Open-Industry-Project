// The count is cumulative for one document, including initialization. A reload starts a
// fresh report. Overlapping samples can finish out of order, so keep the highest count seen.
export class GpuWatch {
  #documents = new WeakMap()
  #watched = 0
  #count = 0
  #distinct = new Set()

  async sample(page) {
    let snap
    try {
      snap = await page.evaluate(() => {
        const r = globalThis.__oipGpuErrors
        if (!r) return null
        return { document: performance.timeOrigin, count: r.count, messages: r.distinct.map(d => d.message) }
      })
    } catch {
      // A navigation or a closing page destroys the execution context.
      return
    }
    if (!snap) return
    let documents = this.#documents.get(page)
    if (!documents) this.#documents.set(page, documents = new Map())
    const previous = documents.get(snap.document)
    if (previous === undefined) this.#watched++
    else if (previous >= snap.count) return
    documents.set(snap.document, snap.count)
    this.#count += snap.count - (previous ?? 0)
    for (const message of snap.messages) {
      if (this.#distinct.size >= 6) break
      this.#distinct.add(message)
    }
  }

  report() {
    return { watched: this.#watched, count: this.#count, distinct: [...this.#distinct] }
  }
}
