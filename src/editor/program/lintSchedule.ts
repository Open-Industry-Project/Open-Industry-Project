// CodeMirror has already waited this long when it calls the lint source.
export const LINT_DELAY = 10
const MAX_WAIT = 250 - LINT_DELAY
const LARGE_DOCUMENT = 65536
const FAST_CHECK = 50

/** Per editor. Let a busy worker finish before materializing another
 * large document while the user is still typing. */
export class LintSchedule {
  #recent = [0, 0, 0]
  #pending?: Promise<unknown>
  #last?: Promise<unknown>

  async check<T>(length: number, current: () => boolean, submit: () => Promise<T>): Promise<T | undefined> {
    if (length <= LARGE_DOCUMENT) {
      this.#recent.fill(0)
      this.#pending = this.#last = undefined
      return submit()
    }

    if (this.#pending) {
      // Multiple edits can wait on the same check. Only the latest
      // document can submit work when it finishes or the wait expires.
      const pending = this.#pending
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, MAX_WAIT)
        const done = () => {
          clearTimeout(timer)
          resolve()
        }
        pending.then(done, done)
      })
    } else {
      // A cold worker or one slow edit should not delay subsequent edits.
      const median = this.#recent.slice().sort((a, b) => a - b)[1]!
      if (median > FAST_CHECK) await new Promise(resolve => setTimeout(resolve, Math.min(MAX_WAIT, median - FAST_CHECK)))
    }
    if (!current()) return
    const start = performance.now()
    const answer = submit()
    // The worker client returns the same promise for an unchanged ask.
    if (answer === this.#last) return answer
    this.#last = this.#pending = answer
    try {
      const result = await answer
      if (this.#pending === answer) {
        this.#recent.shift()
        this.#recent.push(performance.now() - start)
      }
      return result
    } finally {
      if (this.#pending === answer) this.#pending = undefined
    }
  }
}
