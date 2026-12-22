// Signs one file with the company key in DigiCert KeyLocker, then verifies it. electron-builder calls this for the
// installer and the uninstaller (builder.cjs), and scripts/native-installer.mjs for the program's own files.
//
// `smctl sign --simple` sends the file's hash to the cloud HSM and timestamps the result, so the key is never on
// this machine and a signature outlives the certificate. smctl's exit code is not enough: signtool checks every
// file afterwards, and a missing timestamp fails it too.
//
// Env: OIP_SIGN_KEYPAIR, OIP_SMCTL and OIP_SIGNTOOL name another keypair or tool.

const { execFileSync } = require('node:child_process')
const { existsSync, readdirSync } = require('node:fs')
const { join } = require('node:path')

const KEYPAIR = process.env.OIP_SIGN_KEYPAIR || 'key_1638501538'

function smctlPath() {
  return process.env.OIP_SMCTL || 'C:\\Program Files\\DigiCert\\DigiCert One Signing Manager Tools\\smctl.exe'
}

/** The newest Windows SDK signtool, or OIP_SIGNTOOL. */
function signtoolPath() {
  if (process.env.OIP_SIGNTOOL) return process.env.OIP_SIGNTOOL
  const root = 'C:\\Program Files (x86)\\Windows Kits\\10\\bin'
  const versions = existsSync(root) ? readdirSync(root).filter((v) => /^10\./.test(v)).sort().reverse() : []
  for (const v of versions) {
    const p = join(root, v, 'x64', 'signtool.exe')
    if (existsSync(p)) return p
  }
  throw new Error('signtool.exe not found - install the Windows SDK, or set OIP_SIGNTOOL')
}

/** Verify `file`'s Authenticode signature and timestamp; returns the signer's subject line. Throws if either is missing. */
function verifySigned(file) {
  let out
  try {
    out = execFileSync(signtoolPath(), ['verify', '/pa', '/v', file], { encoding: 'utf8' })
  } catch (e) {
    throw new Error(`signature does not verify on ${file}:\n${e.stdout ?? ''}${e.stderr ?? ''}`)
  }
  if (!/The signature is timestamped/i.test(out)) throw new Error(`signed but NOT timestamped: ${file}`)
  // signtool prints the signing chain root -> leaf, then the timestamp's own chain: the publisher is the last
  // "Issued to" before the timestamp section
  const signerSection = out.split(/The signature is timestamped/i)[0]
  const names = [...signerSection.matchAll(/Issued to: (.+)/g)].map((m) => m[1].trim())
  return names[names.length - 1] ?? ''
}

function signFile(file) {
  const out = execFileSync(smctlPath(), ['sign', '--simple', '--keypair-alias', KEYPAIR, '--input', file], { encoding: 'utf8' })
  if (/FAILED|error/i.test(out) && !/SUCCESSFUL/i.test(out)) throw new Error(`smctl could not sign ${file}:\n${out}`)
  return verifySigned(file)
}

/** electron-builder calls this once per file (and per hash algorithm: the release config asks for sha256 only). */
module.exports = async function sign(configuration) {
  const file = configuration.path
  const publisher = signFile(file)
  console.log(`  signed + verified + timestamped: ${file.split(/[\\/]/).pop()} (publisher: ${publisher})`)
}
module.exports.signFile = signFile
module.exports.verifySigned = verifySigned
module.exports.signtoolPath = signtoolPath
