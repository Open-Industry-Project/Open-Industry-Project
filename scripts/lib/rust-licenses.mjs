// Cargo is needed when rebuilding the Wasm, never when bundling it.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

const targets = {
  components: ['engine/components', 'oip-components', 'third-party.json'],
  axis: ['engine/axis', 'oip-axis', 'third-party.json'],
  'plc-text': ['engine/plc-text', 'oip-plc-text', 'third-party.json'],
  recording: ['engine/recording', 'oip-recording', 'third-party.json'],
  physics: ['engine', 'oip-contact', 'contact/third-party.json'],
  world: ['engine/world', 'oip-world', 'third-party.json'],
  renderer: ['engine', 'oip-renderer', 'renderer/third-party.json'],
}

function paths(target) {
  const [dir, name, path] = targets[target]
  const cwd = resolve(import.meta.dirname, '../..', dir)
  const lock = readFileSync(resolve(cwd, 'Cargo.lock'), 'utf8').replace(/\r\n/g, '\n')
  return { cwd, name, file: resolve(cwd, path), digest: createHash('sha256').update(lock).digest('hex') }
}

function read(file) {
  return readFileSync(file, 'utf8').trim().replace(/\r\n/g, '\n')
}

export function buildRustLicenses(target, cargo, check = false) {
  const { cwd, name, file, digest } = paths(target)
  const { packages, resolve: { nodes } } = JSON.parse(execFileSync(cargo, ['metadata', '--locked',
    '--format-version', '1', '--all-features', '--filter-platform', 'wasm32-unknown-unknown'],
  { cwd, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }))
  const deps = new Set([packages.find(pkg => pkg.name === name).id])
  for (const id of deps) {
    for (const dep of nodes.find(node => node.id === id).deps) {
      if (dep.dep_kinds.some(k => k.kind === null)) deps.add(dep.pkg)
    }
  }

  // Some crates publish only an SPDX declaration. Use a verbatim Apache
  // license from the same dependency graph for those offering Apache 2.0.
  const credits = []
  const licenses = []
  function include(text) {
    const key = text.replace(/\s+/g, ' ')
    const i = licenses.findIndex(t => t.replace(/\s+/g, ' ') === key)
    return i === -1 ? licenses.push(text) - 1 : i
  }
  const crates = packages.filter(pkg => pkg.source && deps.has(pkg.id))
    .sort((a, b) => Buffer.compare(Buffer.from(a.name + a.version), Buffer.from(b.name + b.version)))
  const apache = crates.find(p => p.license?.includes('Apache-2.0') && readdirSync(dirname(p.manifest_path)).includes('LICENSE-APACHE'))
  for (const pkg of crates) {
    const { name, version, authors, repository, license } = pkg
    const root = dirname(pkg.manifest_path)
    const texts = readdirSync(root).filter(f => /^(licen[sc]e|unlicense|copyright|copying|notices?)([-._].*)?$/i.test(f)).sort()
      .map(f => [f, include(read(resolve(root, f)))])
    if (!texts.length && license?.includes('Apache-2.0'))
      texts.push(['Apache-2.0', include(read(resolve(dirname(apache.manifest_path), 'LICENSE-APACHE')))])
    if (!texts.length && license === 'CC0-1.0')
      texts.push(['CC0-1.0', include('CC0 1.0 Universal, https://creativecommons.org/publicdomain/zero/1.0/legalcode')])
    if (!texts.length || !license) throw Error('Check Rust license for ' + name)
    credits.push({ name, version, license, authors, repository, texts })
  }
  const result = JSON.stringify({ digest, credits, licenses }, null, 2)
  if (!check) writeFileSync(file, result + '\n')
  else if (result !== read(file)) throw Error('Rebuild license inventory for ' + name)
}

export function rustLicenses(targets) {
  const entries = new Map()
  const seen = new Map()
  // Worker builds finish in any order. Choose the same first copy of shared license text.
  for (const target of [...targets].sort()) {
    const { file, digest } = paths(target)
    const manifest = JSON.parse(read(file))
    if (manifest.digest !== digest) throw Error('Rebuild Rust license inventory for ' + target)
    for (const { name, version, license, authors, repository, texts } of manifest.credits) {
      const key = name + '@' + version
      if (entries.has(key)) continue
      const files = [{ file: 'Cargo.toml', text: [...authors, repository].filter(Boolean).join('\n') }]
      for (const [file, index] of texts) {
        const text = manifest.licenses[index]
        const location = seen.get(text)
        if (!location) seen.set(text, key + ' ' + file)
        files.push({ file, text: location ? '(same text as ' + location + ')' : text })
      }
      entries.set(key, { name, version, license, texts: files })
    }
  }
  return [...entries.values()]
}
