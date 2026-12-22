// The release of the desktop installers: their version, and their upload. .github/workflows/desktop.yml runs both.
//
//   node scripts/native-release.mjs --print-version        the version the next release takes
//   node scripts/native-release.mjs --publish <folder> [--upload]
//
// The version is YYYY.M.N in UTC, where N counts the month's releases from the newest one that either feed serves.
// It must rise as a semantic version, because installed copies compare it that way.
//
// --publish checks every file against the SHA-512 its feed names, as an installed copy will, and stops there unless
// --upload is given. The order of the upload matters: the versioned files, then the feeds, so that no copy reads a
// feed whose file is not there. The copies with a fixed name, which the website links to, go last.
import { execFileSync, execSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { FEED } from './native-installer.mjs'

const BUCKET = 'oip-downloads/desktop'
const WRANGLER = 'wrangler@4.132.0' // = deploy-pages.yml

export const PLATFORMS = [
  { feed: 'latest.yml', files: v => [
    { name: `Open-Industry-Project-Setup-${v}.exe`, type: 'application/vnd.microsoft.portable-executable', stable: 'Open-Industry-Project-Setup.exe', signed: true },
    // electron-updater fetches it by name to download only what changed. The feed does not list it.
    { name: `Open-Industry-Project-Setup-${v}.exe.blockmap`, type: 'application/octet-stream', unlisted: true },
  ] },
  { feed: 'latest-linux.yml', files: v => [
    { name: `Open-Industry-Project-${v}.AppImage`, type: 'application/vnd.appimage', stable: 'Open-Industry-Project.AppImage' },
    { name: `open-industry-project_${v}_amd64.deb`, type: 'application/vnd.debian.binary-package', stable: 'open-industry-project_amd64.deb' },
  ] },
]

const versionOf = text => /^version:\s*(\d+\.\d+\.\d+)\s*$/m.exec(text)?.[1]

export function newer(a, b) {
  const [x, y] = [a, b].map(v => v.split('.').map(Number))
  const i = x.findIndex((n, at) => n !== y[at])
  return i >= 0 && x[i] > y[i]
}

export function nextVersion(served, now = new Date()) {
  const month = `${now.getUTCFullYear()}.${now.getUTCMonth() + 1}.`
  const last = served.reduce((a, b) => a && newer(a, b) ? a : b, undefined)
  const next = month + (last?.startsWith(month) ? Number(last.slice(month.length)) + 1 : 1)
  if (last && !newer(next, last)) throw Error(`${next} is not newer than the released ${last}. Check the clock.`)
  return next
}

/** Does the Windows program carry a signature? The build that signed it verified whose it is. */
export function carriesSignature(bytes) {
  const optional = bytes.readUInt32LE(0x3c) + 24
  // The fifth data directory of a 32-bit or 64-bit program is its certificate table.
  const directories = optional + (bytes.readUInt16LE(optional) === 0x20b ? 112 : 96)
  return bytes.readUInt32LE(directories + 4 * 8 + 4) > 0
}

/** The files of a release in `folder`, each the one its feed describes. */
export function checkFiles(folder, version) {
  return PLATFORMS.map(({ feed, files }) => {
    const text = readFileSync(join(folder, feed), 'utf8')
    if (versionOf(text) !== version) throw Error(`${feed} is not version ${version}`)
    const listed = new Map([...text.matchAll(/-\s+url:\s*(\S+)\s*\n\s+sha512:\s*(\S+)/g)].map(m => [m[1], m[2]]))
    for (const file of files(version)) {
      const path = join(folder, file.name)
      if (!existsSync(path)) throw Error(`${file.name} is missing`)
      if (file.unlisted) continue
      if (listed.get(file.name) !== createHash('sha512').update(readFileSync(path)).digest('base64')) throw Error(`${file.name} is not the file that ${feed} describes`)
    }
    return { feed, files: files(version) }
  })
}

/** The versions that the public feeds serve. An unreadable feed fails, since the count would be a guess. */
async function served() {
  return Promise.all(PLATFORMS.map(async ({ feed }) => {
    const response = await fetch(FEED + feed, { cache: 'no-store' })
    const version = response.ok && versionOf(await response.text())
    if (!version) throw Error(`Cannot read ${FEED}${feed} (HTTP ${response.status})`)
    return version
  }))
}

/** A shared project belongs to the newest build that joined it, and older ones only watch it. A build the website
 *  never served would lock every browser out, so the commit must be on main, which the website deploys. */
function requireOnMain() {
  execFileSync('git', ['fetch', '--quiet', 'origin', 'main'], { stdio: 'inherit' })
  try { execFileSync('git', ['merge-base', '--is-ancestor', 'HEAD', 'FETCH_HEAD']) } catch {
    throw Error('This commit is no longer on main. Start a new release.')
  }
}

async function put(path, name, type, cache) {
  const command = `npx --yes ${WRANGLER} r2 object put "${BUCKET}/${name}" --file "${path}" --content-type ${type} --cache-control "${cache}" --remote`
  // Cloudflare can answer with an error although the file landed. The same upload again is harmless.
  for (const wait of [5000, 15000, 0]) {
    try { return execSync(command, { stdio: 'inherit' }) } catch (error) {
      if (!wait) throw error
      await delay(wait)
    }
  }
}

async function live(feed, version) {
  for (let i = 0; i < 6; i++) {
    await delay(5000 * i)
    const text = await fetch(FEED + feed, { cache: 'no-store' }).then(r => r.text(), () => '')
    if (versionOf(text) === version) return
  }
  throw Error(`${FEED}${feed} does not serve ${version} yet. The files are uploaded.`)
}

async function publish(folder, upload) {
  const version = versionOf(readFileSync(join(folder, 'latest.yml'), 'utf8')) ?? ''
  const platforms = checkFiles(folder, version)
  for (const last of await served()) if (!newer(version, last)) throw Error(`${version} is not newer than the released ${last}. Start a new release.`)
  if (!upload) return console.log(`${version} is complete. Nothing was uploaded.`)
  requireOnMain()
  // Installed copies refuse an unsigned installer, so publishing one would stop their updates.
  for (const { name, signed } of platforms.flatMap(p => p.files)) {
    if (signed && !carriesSignature(readFileSync(join(folder, name)))) throw Error(`${name} is not signed`)
  }
  const files = platforms.flatMap(p => p.files)
  for (const { name, type } of files) await put(join(folder, name), name, type, 'public, max-age=31536000, immutable')
  for (const { feed } of platforms) await put(join(folder, feed), feed, 'text/yaml', 'no-cache')
  for (const { name, type, stable } of files) if (stable) await put(join(folder, name), stable, type, 'public, max-age=300')
  await Promise.all(platforms.map(p => live(p.feed, version)))
  console.log(`${version} is live.`)
}

if (basename(process.argv[1] ?? '') === 'native-release.mjs') {
  const at = process.argv.indexOf('--publish')
  if (process.argv.includes('--print-version')) console.log(nextVersion(await served()))
  else if (at > 0 && process.argv[at + 1]) await publish(resolve(process.argv[at + 1]), process.argv.includes('--upload'))
  else throw Error('Use --print-version or --publish <folder> [--upload].')
}
