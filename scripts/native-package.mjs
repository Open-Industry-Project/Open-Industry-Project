// Build an MSIX from native:build's staging folder. Signing and update checks are opt-in.
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { cefFiles } from './lib/nativeCef.mjs'
import { plctagFiles } from './lib/nativePlctag.mjs'
import { releaseFolder } from './lib/nativePaths.mjs'
import { stageVersion } from './native-stage.mjs'

const root = resolve(import.meta.dirname, '..')
const target = join(root, 'apps/native/target')
const name = 'OpenIndustryProject.Native'
const xml = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')

export function defaultVersion(now = new Date(), build = process.env.GITHUB_RUN_NUMBER ?? '0') {
  const rev = Number(build)
  if (!Number.isInteger(rev) || rev < 0 || rev > 65535) {
    throw Error('Build number must be an integer between 0 and 65535.')
  }
  return `${now.getUTCFullYear()}.${now.getUTCMonth() + 1}.${now.getUTCDate()}.${rev}`
}

export function settings(args, fallback = defaultVersion()) {
  const { values } = parseArgs({ args, options: {
    version: { type: 'string' }, publisher: { type: 'string' },
    thumbprint: { type: 'string' }, 'update-url': { type: 'string' },
  } })
  const version = values.version ?? fallback
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(version) || version.split('.').some(n => String(Number(n)) !== n || Number(n) > 65535)) {
    throw Error('Use a four-number MSIX version with each number between 0 and 65535.')
  }
  const thumbprint = values.thumbprint
  if (thumbprint !== undefined && (!/^[0-9a-f]{40}$/i.test(thumbprint) || !values.publisher?.trim())) {
    throw Error('Signing requires the certificate thumbprint and its exact subject in --publisher.')
  }
  const publisher = values.publisher ?? 'CN=Open Industry Project Prototype'
  if (!publisher.trim() || /[\r\n]/.test(publisher)) throw Error('Invalid publisher.')
  let base
  if (values['update-url'] !== undefined) {
    if (!thumbprint) throw Error('An update feed requires a signed package.')
    base = new URL(values['update-url'])
    if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash || !base.pathname.endsWith('/')) {
      throw Error('Use a public HTTPS directory URL ending in / for --update-url.')
    }
  }
  return { version, publisher, thumbprint, base, file: `oip-native-${version}-x64${thumbprint ? '' : '-unsigned'}.msix` }
}

export function installer({ version, publisher, base, file }) {
  return `<?xml version="1.0" encoding="utf-8"?>
<AppInstaller xmlns="http://schemas.microsoft.com/appx/appinstaller/2018"
  Version="${version}" Uri="${xml(new URL('oip-native.appinstaller', base).href)}">
  <MainPackage Name="${name}" Publisher="${xml(publisher)}" Version="${version}"
    ProcessorArchitecture="x64" Uri="${xml(new URL(file, base).href)}" />
  <UpdateSettings>
    <OnLaunch HoursBetweenUpdateChecks="0" />
  </UpdateSettings>
</AppInstaller>
`
}

export function manifest({ version, publisher }) {
  return `<?xml version="1.0" encoding="utf-8"?>
<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"
  xmlns:uap="http://schemas.microsoft.com/appx/manifest/uap/windows10"
  xmlns:uap3="http://schemas.microsoft.com/appx/manifest/uap/windows10/3"
  xmlns:rescap="http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities"
  IgnorableNamespaces="uap uap3 rescap">
  <Identity Name="${name}" Publisher="${xml(publisher)}" Version="${version}" ProcessorArchitecture="x64" />
  <Properties>
    <DisplayName>Open Industry Project Native</DisplayName>
    <PublisherDisplayName>Open Industry Project</PublisherDisplayName>
    <Logo>Logo50.png</Logo>
  </Properties>
  <Dependencies>
    <TargetDeviceFamily Name="Windows.Desktop" MinVersion="10.0.17763.0" MaxVersionTested="10.0.26100.0" />
  </Dependencies>
  <Resources><Resource Language="en-US" /></Resources>
  <Applications>
    <Application Id="Editor" Executable="oip-native.exe" EntryPoint="Windows.FullTrustApplication">
      <uap:VisualElements DisplayName="Open Industry Project Native" Description="Industrial automation simulator"
        Square150x150Logo="Logo150.png" Square44x44Logo="Logo44.png" BackgroundColor="transparent" />
      <Extensions>
        <uap:Extension Category="windows.fileTypeAssociation">
          <uap:FileTypeAssociation Name="oip-project">
            <uap:DisplayName>Open Industry Project</uap:DisplayName>
            <uap:SupportedFileTypes>
              <uap:FileType>.oip</uap:FileType>
            </uap:SupportedFileTypes>
          </uap:FileTypeAssociation>
        </uap:Extension>
        <uap:Extension Category="windows.fileTypeAssociation">
          <uap:FileTypeAssociation Name="oip-part">
            <uap:DisplayName>Open Industry Project Part</uap:DisplayName>
            <uap:SupportedFileTypes>
              <uap:FileType>.oippart</uap:FileType>
            </uap:SupportedFileTypes>
          </uap:FileTypeAssociation>
        </uap:Extension>
        <uap3:Extension Category="windows.protocol">
          <uap3:Protocol Name="openindustry" Parameters="&quot;%1&quot;">
            <uap:DisplayName>Open Industry Project</uap:DisplayName>
          </uap3:Protocol>
        </uap3:Extension>
      </Extensions>
    </Application>
  </Applications>
  <Capabilities><rescap:Capability Name="runFullTrust" /></Capabilities>
</Package>
`
}

// Only files listed by the last successful web build enter the package. Old hashed bundles can coexist in dist.
export function stagedFiles(stage, platform = process.platform) {
  const web = JSON.parse(readFileSync(join(stage, 'desktop-assets.json'), 'utf8'))
  if (!Array.isArray(web) || !web.includes('app/index.html') || !web.includes('icons/pwa-512x512.png')) {
    throw Error('Missing desktop editor or icon. Run npm run native:build first.')
  }
  const files = [
    ...cefFiles(stage, platform), platform === 'win32' ? 'oip-headless.exe' : 'oip-headless', ...plctagFiles(),
    ...web.map(path => 'dist/' + path),
  ]
  const base = realpathSync(stage) + sep
  for (const file of files) {
    if (/[:\\"\r\n]/.test(file) || file.split('/').some(p => p === '' || p === '.' || p === '..')) throw Error('Invalid package path')
    const actual = realpathSync(join(stage, file))
    if (!actual.startsWith(base) || !statSync(actual).isFile()) throw Error('Unexpected package input ' + file)
  }
  return files
}

function windowsSdk() {
  const bin = join(process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)', 'Windows Kits/10/bin')
  const sdk = readdirSync(bin)
    .filter(n => /^10\.0\.\d+\.\d+$/.test(n))
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
    .map(dir => join(bin, dir, 'x64'))
    .find(path => existsSync(join(path, 'makeappx.exe')))
  if (!sdk) throw Error('Install the Windows SDK with MakeAppx.')
  return sdk
}

async function pack() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('Packaging requires Windows x64.')
  const config = settings(process.argv.slice(2))
  const sdk = windowsSdk()
  const stage = join(target, releaseFolder)
  if (!existsSync(join(stage, 'desktop-assets.json'))) throw Error('Run npm run native:build before packaging.')
  const ready = stageVersion(stage)
  const files = stagedFiles(stage)
  const out = join(target, 'packages')
  const source = join(out, 'manifest')
  mkdirSync(source, { recursive: true })
  writeFileSync(join(source, 'AppxManifest.xml'), manifest(config))
  const sharp = (await import('sharp')).default
  const extras = ['AppxManifest.xml']
  for (const size of [44, 50, 150]) {
    const logo = 'Logo' + size + '.png'
    await sharp(join(stage, 'dist/icons/pwa-512x512.png')).resize(size).png().toFile(join(source, logo))
    extras.push(logo)
  }
  const mapping = join(source, 'files.txt')
  const entry = (dir, file) => `"${join(dir, file)}" "${file.replaceAll('/', '\\')}"`
  const lines = ['[Files]', ...files.map(f => entry(stage, f)), ...extras.map(f => entry(source, f)), '']
  writeFileSync(mapping, '\uFEFF' + lines.join('\r\n'), 'utf16le')
  const { msix, feed } = packageFiles({ config, stage, ready, sdk, mapping, out })
  if (feed) console.log('App Installer update descriptor', feed)
  if (!config.thumbprint) {
    console.log('Unsigned development package. Sign with a trusted code-signing certificate before installing.')
  }
  console.log('Windows package', msix)
}

// Keep the previous release intact through packing, signing and verification.
export function packageFiles({ config, stage, ready, sdk, mapping, out }, run = execFileSync) {
  const temp = join(out, '.pack-' + randomUUID())
  const candidate = temp + '.msix'
  const descriptor = temp + '.appinstaller'
  const msix = join(out, config.file)
  const feed = config.base && config.thumbprint ? join(out, 'oip-native.appinstaller') : undefined
  try {
    run(join(sdk, 'makeappx.exe'), ['pack', '/f', mapping, '/p', candidate], { stdio: 'inherit' })
    if (config.thumbprint) {
      const tool = join(sdk, 'signtool.exe')
      run(tool, ['sign', '/fd', 'SHA256', '/sha1', config.thumbprint, candidate], { stdio: 'inherit' })
      run(tool, ['verify', '/pa', candidate], { stdio: 'inherit' })
    }
    if (feed) writeFileSync(descriptor, installer(config), { flag: 'wx' })
    if (stageVersion(stage) !== ready) throw Error('Desktop staging changed while packaging. Retry after native:build.')
    renameSync(candidate, msix)
    if (feed) renameSync(descriptor, feed)
    return { msix, feed }
  } finally {
    rmSync(candidate, { force: true })
    rmSync(descriptor, { force: true })
  }
}

if (basename(process.argv[1] ?? '') === 'native-package.mjs') await pack()
