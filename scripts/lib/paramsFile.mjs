// `--params-file <file>`: the --params text read from a file, for a value a shell would change on the way. Windows
// PowerShell 5.1 strips the double quotes inside an argument it passes to a native command (so `k="a\nb"` arrives
// as the bare `k=a\nb`, and the \n stays two characters), and `npm run` on Windows goes through cmd.exe, which ends
// the command at a line break inside an argument and drops the rest without an error.
//
// The file holds what --params would: a JSON object, or k=v pairs. A UTF-8 byte order mark (what PowerShell 5's
// Set-Content and Out-File write) is dropped, and so is the line break at the end of the file.

import { readFileSync } from 'node:fs'

/** The params text in `path`; throws an Error naming the file when it cannot be read. */
export function readParamsFile(path) {
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (e) {
    throw new Error(`--params-file ${path}: ${e.code === 'ENOENT' ? 'no such file' : e.message}`)
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  return text.replace(/\r?\n$/, '')
}
