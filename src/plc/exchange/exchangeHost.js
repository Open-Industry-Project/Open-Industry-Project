// Lazy Wasm host for oip-plc-exchange. Plain ESM (.js) so bare Node oracle
// scripts, Vite, Vitest, and tsc all load the exact same binary.
import { plcExchangeBytes } from '../oipPlcExchange.generated.js'

const enc = new globalThis.TextEncoder()
const dec = new globalThis.TextDecoder()

let instance = null

function decodeBase64(b64) {
  if (typeof globalThis.Buffer !== 'undefined') return globalThis.Buffer.from(b64, 'base64')
  const bin = globalThis.atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function host() {
  if (!instance) {
    const mod = new globalThis.WebAssembly.Module(decodeBase64(plcExchangeBytes()))
    instance = new globalThis.WebAssembly.Instance(mod)
  }
  return instance.exports
}

/** Call a JSON-encoded operation in oip-plc-exchange. Throws on `{ ok: false, error }`. */
export function callExchange(op, text, args) {
  const exp = host()
  const textBytes = enc.encode(text)
  const argsBytes = args === undefined ? new Uint8Array(0) : enc.encode(JSON.stringify(args))
  const textPtr = exp.text_buffer(textBytes.length)
  new Uint8Array(exp.memory.buffer, textPtr, textBytes.length).set(textBytes)
  const argsPtr = exp.args_buffer(argsBytes.length)
  if (argsBytes.length > 0) {
    new Uint8Array(exp.memory.buffer, argsPtr, argsBytes.length).set(argsBytes)
  }
  const outPtr = exp.exchange_json(op)
  const outLen = exp.output_len()
  const slice = new Uint8Array(exp.memory.buffer, outPtr, outLen).slice()
  const parsed = JSON.parse(dec.decode(slice))
  if (!parsed.ok) throw new Error(parsed.error || 'PLC exchange error')
  return parsed
}

function escXml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** Serialize a parsed XmlNode tree back to XML for direct unit-test helpers. */
export function serializeXml(n) {
  const attrs = Object.entries(n.attrs).map(([k, v]) => ` ${k}="${escXml(v)}"`).join('')
  const body = escXml(n.text) + n.children.map(serializeXml).join('')
  return body ? `<${n.name}${attrs}>${body}</${n.name}>` : `<${n.name}${attrs}/>`
}
