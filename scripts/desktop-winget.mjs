// Write the WinGet manifest for a published Windows release.
//
//   node scripts/desktop-winget.mjs <version> [--out <dir>] [--installer <file>]
//
// WinGet is Windows' package manager. Its catalogue (github.com/microsoft/winget-pkgs) holds, for each version of an
// app, three small files naming the installer's address, its SHA-256 and how to run it. Nothing is hosted there: a
// `winget install` downloads the installer from the release feed. This writes those files for one version, into
// <out>/manifests/o/OpenIndustryProject/OpenIndustryProject/<version>/, the path the catalogue keeps them at.
// Sending them is a pull request to the catalogue, made by a person. `winget validate --manifest <that folder>`
// checks them first.
//
// The installer is listed twice, once for each scope, at the same address:
//   user      a plain silent install, for the person running it. That copy updates itself (updater.cjs).
//   machine   `/allusers`, for all users of the computer (installer.nsh). `winget install --scope machine`, which is
//             what software management runs. That copy does not update itself, so `winget upgrade` is its update.
//
// The hash is of the published file, downloaded from the feed, unless --installer names a local copy of it. A
// version that is not published yet has no address to list, so this runs after a release.
/* global process, console, fetch */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ID = 'OpenIndustryProject.OpenIndustryProject'
const MANIFEST_VERSION = '1.28.0'
// the publisher's own site; the app's is PackageUrl (package.json `homepage`)
const PUBLISHER_URL = 'https://autstand.com/'
const REPO = 'https://github.com/Open-Industry-Project/Open-Industry-Project'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const shell = JSON.parse(readFileSync(join(root, 'apps', 'desktop', 'package.json'), 'utf8'))
const app = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

const args = process.argv.slice(2)
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
const version = args.find((a, i) => /^\d+\.\d+\.\d+$/.test(a) && !['--out', '--installer'].includes(args[i - 1]))
if (!version) {
  console.error('usage: node scripts/desktop-winget.mjs <version> [--out <dir>] [--installer <file>]')
  process.exit(2)
}
const feed = shell.build.publish[0].url.replace(/\/$/, '')
const url = `${feed}/${shell.build.nsis.artifactName.replace('${version}', version).replace('${ext}', 'exe')}`

let bytes
if (opt('--installer')) bytes = readFileSync(opt('--installer'))
else {
  const res = await fetch(url)
  if (!res.ok) {
    console.error(`desktop winget: ${url} answered ${res.status}. A manifest lists a published installer, so release ${version} first.`)
    process.exit(1)
  }
  bytes = Buffer.from(await res.arrayBuffer())
}
const sha256 = createHash('sha256').update(bytes).digest('hex').toUpperCase()

const head = `PackageIdentifier: ${ID}\nPackageVersion: ${version}\n`
const tail = (type) => `ManifestType: ${type}\nManifestVersion: ${MANIFEST_VERSION}\n`
const schema = (type) => `# yaml-language-server: $schema=https://aka.ms/winget-manifest.${type}.${MANIFEST_VERSION}.schema.json\n\n`
const installerEntry = (scope, extra) => `- Architecture: x64\n  Scope: ${scope}\n  InstallerUrl: ${url}\n  InstallerSha256: ${sha256}\n${extra}`

const files = {
  [`${ID}.yaml`]: `${schema('version')}${head}DefaultLocale: en-US\n${tail('version')}`,
  [`${ID}.installer.yaml`]: `${schema('installer')}${head}InstallerType: nullsoft
UpgradeBehavior: install
Installers:
${installerEntry('user', '')}${installerEntry('machine', '  InstallerSwitches:\n    Custom: /allusers\n  ElevationRequirement: elevationRequired\n')}${tail('installer')}`,
  [`${ID}.locale.en-US.yaml`]: `${schema('defaultLocale')}${head}PackageLocale: en-US
Publisher: ${shell.build.win.signtoolOptions.publisherName}
PublisherUrl: ${PUBLISHER_URL}
PublisherSupportUrl: ${REPO}/issues
Author: ${shell.author}
PackageName: ${shell.build.productName}
PackageUrl: ${shell.homepage}
License: ${app.license}
LicenseUrl: ${REPO}/blob/main/LICENSE
Copyright: ${shell.build.copyright}
ShortDescription: ${app.description}
Description: ${shell.build.linux.description}
Tags:
- automation
- iec-61131-3
- plc
- simulation
${tail('defaultLocale')}`,
}

const dir = join(resolve(opt('--out') ?? '.'), 'manifests', ID[0].toLowerCase(), ...ID.split('.'), version)
mkdirSync(dir, { recursive: true })
for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text)
console.log(`desktop winget: ${version} written to ${dir}\n  ${url}\n  sha256 ${sha256}\n  check it with: winget validate --manifest "${dir}"`)
