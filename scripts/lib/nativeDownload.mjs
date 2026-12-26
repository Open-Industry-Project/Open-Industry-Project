// The downloads of the native build. A server that is briefly unavailable must not fail a release build.
import console from 'node:console'
import { setTimeout as delay } from 'node:timers/promises'

/** The bytes at `url`. Tries again after a lost connection or an answer that can pass (408, 429 and 5xx).
 *  The caller checks the hash. */
export async function download(url, waits = [2000, 10000, 30000]) {
  console.log('Downloading', url)
  for (let attempt = 0; ; attempt++) {
    let problem
    try {
      const response = await fetch(url)
      if (response.ok) return Buffer.from(await response.arrayBuffer())
      await response.body?.cancel()
      problem = Error(`${url}: HTTP ${response.status}`)
      if (response.status < 500 && ![408, 429].includes(response.status)) attempt = waits.length
    } catch (error) {
      problem = Error(`${url}: ${error.cause?.message ?? error.message}`, { cause: error })
    }
    if (attempt >= waits.length) throw problem
    console.log(`${problem.message}. Trying again in ${waits[attempt] / 1000} s`)
    await delay(waits[attempt])
  }
}
