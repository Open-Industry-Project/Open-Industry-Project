// libplctag, the EtherNet/IP library that the desktop app loads (apps/native/src/services/clients/eip.rs).
// One pinned release for each platform. Each archive is checked against its SHA-256 before anything is unpacked,
// because the app loads this native code. To change the version, change the hashes with it.
//
// Each archive has the library, which goes into the app, and ab_server, libplctag's own Logix simulator, which
// only the tests run. The library is used under the MPL-2.0.
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { inflateRawSync } from 'node:zlib'

const version = '2.7.3'
const release = `https://github.com/libplctag/libplctag/releases/download/v${version}/libplctag_${version}_`
const license = {
  url: `https://raw.githubusercontent.com/libplctag/libplctag/v${version}/LICENSE-1.MPL`,
  sha256: 'fab3dd6bdab226f1c08630b1dd917e11fcb4ec5e1e020e2c16f83a0a13863e85',
}

const PLATFORMS = {
  'win32-x64': {
    archive: 'windows_x64_tools.zip', library: 'plctag.dll', server: 'ab_server.exe',
    sha256: 'a8879975b95bf1d7a7d69510002dc04c3390f1c48fbb64e7b3de1eeb70748f58',
  },
  'linux-x64': {
    archive: 'ubuntu_x64_tools.zip', library: 'libplctag.so', server: 'ab_server',
    sha256: '0914bfec8770a07fbcd3f7ba99d7243311ae0aefe40bc2b00ac6af5c7ebf2597',
  },
  'darwin-arm64': {
    archive: 'macos_aarch64_tools.zip', library: 'libplctag.dylib', server: 'ab_server',
    sha256: '1cae57cd1d4aa51da301c163c64deea6cc4721606aa4affcd4e8193db45e3a5f',
  },
  'darwin-x64': {
    archive: 'macos_x64_tools.zip', library: 'libplctag.dylib', server: 'ab_server',
    sha256: '825ab4c6120453618498698583e13610b1f8e536ba349c2dd8072a55e02463a7',
  },
}
const notice = 'LICENSE-libplctag.txt'

function platformSpec() {
  const key = `${process.platform}-${process.arch}`
  const spec = PLATFORMS[key]
  if (!spec) throw Error(`libplctag has no pinned build for ${key} (there are: ${Object.keys(PLATFORMS).join(', ')}).`)
  return spec
}

/** The files that stagePlctag puts beside the program. */
export const plctagFiles = () => [platformSpec().library, notice]

async function download(url, sha256) {
  console.log('Downloading', url)
  const response = await fetch(url)
  if (!response.ok) throw Error(`${url}: HTTP ${response.status}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  const hash = createHash('sha256').update(bytes).digest('hex')
  if (hash !== sha256) throw Error(`${url}: the SHA-256 is ${hash}, expected ${sha256}`)
  return bytes
}

/** The files of a zip archive with these names, whichever folder they are in. */
export function unzip(zip, names) {
  const files = new Map()
  // The directory's end record is in the last 64 KiB and has a comment of any length behind it.
  let end = zip.length - 22
  while (end >= 0 && zip.readUInt32LE(end) !== 0x06054b50) end--
  if (end < 0) throw Error('Not a zip archive')
  let at = zip.readUInt32LE(end + 16)
  for (let left = zip.readUInt16LE(end + 10); left > 0; left--) {
    if (zip.readUInt32LE(at) !== 0x02014b50) throw Error('Damaged zip directory')
    const method = zip.readUInt16LE(at + 10)
    const packed = zip.readUInt32LE(at + 20)
    const size = zip.readUInt32LE(at + 24)
    const nameLength = zip.readUInt16LE(at + 28)
    const local = zip.readUInt32LE(at + 42)
    const name = zip.toString('utf8', at + 46, at + 46 + nameLength).replace(/^.*\//, '')
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32)
    if (!names.includes(name)) continue
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28)
    const data = zip.subarray(start, start + packed)
    if (method !== 0 && method !== 8) throw Error(`${name}: zip method ${method} is not supported`)
    const bytes = method === 0 ? Buffer.from(data) : inflateRawSync(data)
    if (bytes.length !== size) throw Error(`${name}: unpacked to the wrong size`)
    files.set(name, bytes)
  }
  return files
}

/** The folder with the library, its license and ab_server, downloaded on first use. */
export async function plctagSdk(target) {
  const spec = platformSpec()
  const sdk = join(target, 'libplctag-' + version)
  if (existsSync(sdk)) return sdk
  const files = unzip(await download(release + spec.archive, spec.sha256), [spec.library, spec.server])
  files.set(notice, await download(license.url, license.sha256))
  mkdirSync(target, { recursive: true })
  // The folder gets its name last, so a folder with that name is complete.
  const temp = mkdtempSync(join(target, 'libplctag-download-'))
  try {
    for (const name of [spec.library, spec.server, notice]) {
      if (!files.has(name)) throw Error(`${spec.archive} has no ${name}`)
      writeFileSync(join(temp, name), files.get(name))
      if (name !== notice) chmodSync(join(temp, name), 0o755)
    }
    renameSync(temp, sdk)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
  return sdk
}

/** Put the library and its license into the folder of the program. */
export function stagePlctag(sdk, folder) {
  for (const name of plctagFiles()) copyFileSync(join(sdk, name), join(folder, name))
}

// `node scripts/lib/nativePlctag.mjs` fetches it for the Rust tests.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(await plctagSdk(resolve(import.meta.dirname, '../../apps/native/target')))
}
