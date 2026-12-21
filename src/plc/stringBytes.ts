// A conversion reads or writes the whole array, starting at its declared lower bound.
// The byte order and padding rules are simulator choices described in docs/st-conformance.md.

import { isArray, StError, type DataType, type SourcePos } from './types'

export type TextEncoding = 'STRING' | 'WSTRING' | 'USTRING'

export const BYTE_ENCODERS: Readonly<Record<string, TextEncoding>> = {
  STRING_TO_ARRAY_OF_BYTE: 'STRING',
  WSTRING_TO_ARRAY_OF_BYTE: 'WSTRING',
  USTRING_TO_ARRAY_OF_BYTE: 'USTRING',
}
export const BYTE_DECODERS: Readonly<Record<string, TextEncoding>> = {
  ARRAY_OF_BYTE_TO_STRING: 'STRING',
  ARRAY_OF_BYTE_TO_WSTRING: 'WSTRING',
  ARRAY_OF_BYTE_TO_USTRING: 'USTRING',
}

export function checkByteArray(t: DataType, name: string, pos: SourcePos): void {
  if (!isArray(t) || t.dims.length !== 1 || t.elem !== 'BYTE') {
    throw new StError(`${name} needs a one-dimensional ARRAY OF BYTE`, pos)
  }
}

function checkSize(type: TextEncoding, size: number, pos: SourcePos): void {
  if (type === 'WSTRING' && size % 2 !== 0) throw new StError('WSTRING needs an even number of bytes for UTF-16LE', pos)
}

/** Validate before writing so that a failure leaves the destination intact. */
export function encodeBytes(type: TextEncoding, text: string, destination: Uint8Array | number[], pos: SourcePos): void {
  checkSize(type, destination.length, pos)
  if (text.includes('\0')) throw new StError(`${type} cannot encode a NUL character in a zero-padded byte array`, pos)
  if (type === 'STRING' && /[\u0100-\uffff]/.test(text)) throw new StError('STRING contains a character outside Latin-1', pos)
  if (/[\ud800-\udfff]/u.test(text)) throw new StError(`${type} contains an unpaired surrogate`, pos)
  const utf8 = type === 'USTRING' ? new TextEncoder().encode(text) : null
  const size = utf8?.length ?? text.length * (type === 'WSTRING' ? 2 : 1)
  if (size > destination.length) throw new StError(`${type} needs ${size} bytes, but the array holds ${destination.length}`, pos)
  if (utf8) {
    if (destination instanceof Uint8Array) destination.set(utf8)
    else for (let i = 0; i < size; i++) destination[i] = utf8[i]!
  } else {
    for (let i = 0, next = 0; i < text.length; i++) {
      const unit = text.charCodeAt(i)
      destination[next++] = unit & 255
      if (type === 'WSTRING') destination[next++] = unit >>> 8
    }
  }
  destination.fill(0, size)
}

export function decodeBytes(type: TextEncoding, bytes: Uint8Array, pos: SourcePos): string {
  checkSize(type, bytes.length, pos)
  let end = bytes.length
  if (type === 'WSTRING') {
    while (end > 0 && !bytes[end - 2] && !bytes[end - 1]) end -= 2
  } else {
    while (end > 0 && !bytes[end - 1]) end--
  }
  let text = ''
  if (type === 'STRING') {
    // The web platform's "latin1" decoder maps some bytes to Windows-1252 instead of their exact values.
    for (let i = 0; i < end; i++) text += String.fromCharCode(bytes[i]!)
  } else {
    const encoding = type === 'WSTRING' ? 'utf-16le' : 'utf-8'
    try {
      text = new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, end))
    } catch {
      throw new StError(`invalid ${encoding.toUpperCase()} in byte array`, pos)
    }
  }
  if (text.includes('\0')) throw new StError('byte array has data following a NUL character', pos)
  return text
}
