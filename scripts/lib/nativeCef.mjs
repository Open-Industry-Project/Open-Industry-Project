// Chromium for the native editor: the official CEF build that apps/native/Cargo.lock asks for. The native build
// downloads it, and the browser's files have no part of it.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync, copyFileSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync,
  rmSync, statSync, writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { buildVersion, numericBuildVersion } from './build-id.mjs'

const root = resolve(import.meta.dirname, '../..')
const version = '158.0.7'
const tag = `cef_binary_${version}+g8900448+chromium-158.0.8127.108`

const PLATFORMS = {
  'win32-x64': {
    build: `${tag}_windows64_minimal`,
    sha256: '023833365c59078555fc083642083dfdd047213bc91f2fbf54074089bfc3e9af',
  },
  'linux-x64': {
    build: `${tag}_linux64_minimal`,
    sha1: '8254a68ce46a6eff19c76ad964dcab5f5d50b02d',
  },
  'darwin-arm64': {
    build: `${tag}_macosarm64_minimal`,
    sha1: '065a3f6ef3b792f634a000043e66904435a40b9f',
  },
  'darwin-x64': {
    build: `${tag}_macosx64_minimal`,
    sha1: '7bbdda4e68b311ad5b62aa163b64e3afbfd870c1',
  },
}

function platformSpec() {
  const key = `${process.platform}-${process.arch}`
  const spec = PLATFORMS[key]
  if (!spec) throw Error(`Unsupported native desktop platform: ${key} (supported: ${Object.keys(PLATFORMS).join(', ')}).`)
  return spec
}

export const cefSdkPath = target => join(target, 'cef-' + version)

const MAC_CEF_ID = '@rpath/Chromium Embedded Framework.framework/Chromium Embedded Framework'

// CEF's macOS framework ships with an @executable_path install name, which ignores
// linker rpaths in helper bundles and `cargo test` binaries.
function ensureMacFrameworkRpath(dir) {
  if (process.platform !== 'darwin') return
  const binary = join(dir, 'Chromium Embedded Framework.framework', 'Chromium Embedded Framework')
  if (!existsSync(binary)) return
  const current = execFileSync('otool', ['-D', binary], { encoding: 'utf8' }).trim().split(/\r?\n/).pop()?.trim()
  if (current === MAC_CEF_ID) return
  execFileSync('install_name_tool', ['-id', MAC_CEF_ID, binary], { stdio: 'inherit' })
  execFileSync('codesign', ['--force', '--sign', '-', binary], { stdio: 'inherit' })
}

// Windows runtime files. WebGPU and headless console starters are omitted because Rust draws the viewport.
const winRuntime = ['chrome_100_percent.pak', 'chrome_200_percent.pak', 'chrome_elf.dll', 'd3dcompiler_47.dll',
  'icudtl.dat', 'libcef.dll', 'resources.pak', 'v8_context_snapshot.bin']
const linuxRuntime = ['chrome_100_percent.pak', 'chrome_200_percent.pak', 'icudtl.dat', 'libcef.so',
  'libvk_swiftshader.so', 'libvulkan.so.1', 'resources.pak', 'v8_context_snapshot.bin', 'vk_swiftshader_icd.json']
const notices = { 'LICENSE-CEF.txt': 'LICENSE.txt', 'LICENSES-Chromium.html': 'CREDITS.html' }

/** Every file that stageCef puts into the folder `stage` on Windows or Linux. */
export const cefFiles = (stage, platform = process.platform) => [
  ...platform === 'linux' ? ['oip-native', ...linuxRuntime] : ['oip-native.exe', 'oip-native.dll', ...winRuntime],
  ...Object.keys(notices),
  ...readdirSync(join(stage, 'locales')).map(file => 'locales/' + file)]

/** The folder with the SDK, downloaded on first use. */
export async function cefSdk(target) {
  const spec = platformSpec()
  const wanted = /name = "cef"\r?\nversion = "[^"+]*\+([^"]+)"/.exec(readFileSync(join(root, 'apps/native/Cargo.lock'), 'utf8'))?.[1]
  if (wanted !== version) throw Error(`Cargo.lock asks for CEF ${wanted}. Name its archive in scripts/lib/nativeCef.mjs.`)
  const sdk = cefSdkPath(target)
  // The notices move last, so they say that the rest is there.
  const ready = join(sdk, 'CREDITS.html')
  if (existsSync(ready)) {
    ensureMacFrameworkRpath(sdk)
    return sdk
  }
  const tar = process.platform === 'win32' ? join(process.env.SystemRoot, 'System32/tar.exe') : 'tar'
  if (process.platform === 'win32' && !execFileSync(tar, ['--version'], { encoding: 'utf8' }).includes('bz2lib')) {
    throw Error('The tar of this Windows cannot unpack bzip2, which Chromium comes in. Build on Windows 11.')
  }
  const url = `https://cef-builds.spotifycdn.com/${encodeURIComponent(spec.build)}.tar.bz2`
  console.log('Downloading', url)
  const response = await fetch(url)
  if (!response.ok) throw Error(`${url}: HTTP ${response.status}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  if (spec.sha256) {
    const hash = createHash('sha256').update(bytes).digest('hex')
    if (hash !== spec.sha256) throw Error(`${url}: the SHA-256 is ${hash}, expected ${spec.sha256}`)
  } else if (spec.sha1) {
    const hash = createHash('sha1').update(bytes).digest('hex')
    if (hash !== spec.sha1) throw Error(`${url}: the SHA-1 is ${hash}, expected ${spec.sha1}`)
  }
  mkdirSync(sdk, { recursive: true })
  const temp = mkdtempSync(join(target, 'cef-download-'))
  try {
    const archive = join(temp, 'cef.tar.bz2')
    writeFileSync(archive, bytes)
    if (process.platform === 'darwin') {
      execFileSync(tar, ['-xjf', archive, '-C', temp, '--strip-components', '1'], { stdio: 'inherit' })
      const move = (from, to) => {
        if (!existsSync(to) && existsSync(from)) renameSync(from, to)
      }
      move(
        join(temp, 'Release', 'Chromium Embedded Framework.framework'),
        join(sdk, 'Chromium Embedded Framework.framework'),
      )
      move(join(temp, 'LICENSE.txt'), join(sdk, 'LICENSE.txt'))
      move(join(temp, 'CREDITS.html'), join(sdk, 'CREDITS.html'))
    } else {
      mkdirSync(join(sdk, 'locales'), { recursive: true })
      const tarArgs = process.platform === 'win32'
        ? ['-xf', archive, '-C', temp, '--strip-components', '1', '*/LICENSE.txt', '*/CREDITS.html', '*/Release/*', '*/Resources/*']
        : ['-xjf', archive, '-C', temp, '--strip-components', '1']
      execFileSync(tar, tarArgs, { stdio: 'inherit' })
      // The Linux library carries 1.2 GB of debug symbols, which made the packages twice as large.
      if (process.platform === 'linux') execFileSync('strip', ['--strip-unneeded', join(temp, 'Release/libcef.so')], { stdio: 'inherit' })
      const move = (dir, files) => {
        for (const file of files) if (!existsSync(join(sdk, file))) renameSync(join(temp, dir, file), join(sdk, file))
      }
      move('Release', readdirSync(join(temp, 'Release')))
      move('Resources', readdirSync(join(temp, 'Resources')).filter(file => file !== 'locales'))
      move('Resources', readdirSync(join(temp, 'Resources/locales')).map(file => 'locales/' + file))
      move('.', ['LICENSE.txt', 'CREDITS.html'])
    }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
  ensureMacFrameworkRpath(sdk)
  return sdk
}

/** CEF's Windows starter with our name and icon. The sandbox needs the program that Chromium's own compiler linked.
 *  It loads the library of the same name beside it. Explorer, Task Manager and the window show what is set here. */
async function starter(sdk) {
  const { Data, NtExecutable, NtExecutableResource, Resource } = await import('resedit')
  const program = NtExecutable.from(readFileSync(join(sdk, 'bootstrap.exe')))
  const resources = NtExecutableResource.from(program)
  const { entries } = resources
  const [group] = Resource.IconGroupEntry.fromEntries(entries)
  const { icons } = Data.IconFile.from(readFileSync(join(root, 'apps/native/oip-logo.ico')))
  Resource.IconGroupEntry.replaceIconsForResource(entries, group.id, group.lang, icons.map(icon => icon.data))
  const [info] = Resource.VersionInfo.fromEntries(entries)
  const [language] = info.getAllLanguagesForStringValues()
  const numeric = numericBuildVersion(4)
  info.setFileVersion(numeric, language.lang)
  info.setProductVersion(numeric, language.lang)
  info.setStringValues(language, {
    FileDescription: 'Open Industry Project Native',
    ProductName: 'Open Industry Project',
    ProductVersion: buildVersion(),
    InternalName: 'oip-native',
    OriginalFilename: 'oip-native.exe',
  })
  info.outputToResourceEntries(entries)
  resources.outputResource(program)
  return Buffer.from(program.generate())
}

function macInfoPlist(shortVersion, bundleVersion) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleDisplayName</key><string>Open Industry Project</string>
  <key>CFBundleExecutable</key><string>oip-native</string>
  <key>CFBundleIdentifier</key><string>org.openindustryproject.native</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>Open Industry Project</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${shortVersion}</string>
  <key>CFBundleVersion</key><string>${bundleVersion}</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSSupportsAutomaticGraphicsSwitching</key><true/>
  <key>LSEnvironment</key>
  <dict>
    <key>MallocNanoZone</key><string>0</string>
  </dict>
  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleURLName</key><string>org.openindustryproject.native</string>
      <key>CFBundleURLSchemes</key><array><string>openindustry</string></array>
    </dict>
  </array>
  <key>CFBundleDocumentTypes</key>
  <array>
    <dict>
      <key>CFBundleTypeExtensions</key><array><string>oip</string></array>
      <key>CFBundleTypeName</key><string>Open Industry Project</string>
      <key>CFBundleTypeRole</key><string>Editor</string>
    </dict>
    <dict>
      <key>CFBundleTypeExtensions</key><array><string>oippart</string></array>
      <key>CFBundleTypeName</key><string>Open Industry Project Part</string>
      <key>CFBundleTypeRole</key><string>Editor</string>
    </dict>
  </array>
</dict>
</plist>
`
}

function macHelperPlist(helperName, suffixId, shortVersion, bundleVersion) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleDisplayName</key><string>${helperName}</string>
  <key>CFBundleExecutable</key><string>${helperName}</string>
  <key>CFBundleIdentifier</key><string>org.openindustryproject.native.helper${suffixId}</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>${helperName}</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${shortVersion}</string>
  <key>CFBundleVersion</key><string>${bundleVersion}</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>LSUIElement</key><string>1</string>
  <key>NSSupportsAutomaticGraphicsSwitching</key><true/>
  <key>LSEnvironment</key>
  <dict>
    <key>MallocNanoZone</key><string>0</string>
  </dict>
</dict>
</plist>
`
}

const MAC_HELPERS = [
  ['Helper', ''],
  ['Helper (GPU)', '.gpu'],
  ['Helper (Renderer)', '.renderer'],
  ['Helper (Plugin)', '.plugin'],
  ['Helper (Alerts)', '.alerts'],
]

/** Put the program and the Chromium it needs into the folder `stage`. Stages share one Chromium through hard links, so a
 *  file there is replaced and never written in place. */
export async function stageCef(sdk, stage, release) {
  function link(from, to) {
    const [source, file] = [join(sdk, from), join(stage, to)]
    if (!existsSync(source)) throw Error(`The Chromium SDK has no ${from}. Correct the file lists in scripts/lib/nativeCef.mjs.`)
    if (statSync(source, { bigint: true }).ino === statSync(file, { bigint: true, throwIfNoEntry: false })?.ino) return
    rmSync(file, { force: true })
    try { linkSync(source, file) } catch { copyFileSync(source, file) }
  }
  if (process.platform === 'win32') {
    mkdirSync(join(stage, 'locales'), { recursive: true })
    for (const file of winRuntime) link(file, file)
    for (const file of readdirSync(join(sdk, 'locales'))) link('locales/' + file, 'locales/' + file)
    for (const [name, file] of Object.entries(notices)) link(file, name)
    const exe = join(stage, 'oip-native.exe')
    rmSync(exe, { force: true })
    writeFileSync(exe, await starter(sdk))
    copyFileSync(join(release, 'oip_native.dll'), join(stage, 'oip-native.dll'))
    return
  }
  if (process.platform === 'darwin') {
    const appDir = join(stage, 'Open Industry Project.app', 'Contents')
    mkdirSync(join(appDir, 'MacOS'), { recursive: true })
    mkdirSync(join(appDir, 'Frameworks'), { recursive: true })
    mkdirSync(join(appDir, 'Resources'), { recursive: true })
    const shortVersion = numericBuildVersion(3)
    const bundleVersion = numericBuildVersion(4)
    writeFileSync(join(appDir, 'Info.plist'), macInfoPlist(shortVersion, bundleVersion))
    const bin = join(appDir, 'MacOS', 'oip-native')
    copyFileSync(join(release, 'oip-native'), bin)
    chmodSync(bin, 0o755)
    const fwDst = join(appDir, 'Frameworks', 'Chromium Embedded Framework.framework')
    if (!existsSync(fwDst)) {
      cpSync(join(sdk, 'Chromium Embedded Framework.framework'), fwDst, { recursive: true })
    } else {
      ensureMacFrameworkRpath(join(appDir, 'Frameworks'))
    }
    for (const [label, suffixId] of MAC_HELPERS) {
      const helperName = `Open Industry Project ${label}`
      const helperContents = join(appDir, 'Frameworks', `${helperName}.app`, 'Contents')
      mkdirSync(join(helperContents, 'MacOS'), { recursive: true })
      writeFileSync(join(helperContents, 'Info.plist'), macHelperPlist(helperName, suffixId, shortVersion, bundleVersion))
      const helperBin = join(helperContents, 'MacOS', helperName)
      rmSync(helperBin, { force: true })
      try { linkSync(bin, helperBin) } catch { copyFileSync(bin, helperBin) }
      chmodSync(helperBin, 0o755)
    }
    for (const [name, file] of Object.entries(notices)) {
      copyFileSync(join(sdk, file), join(appDir, 'Resources', name))
    }
    return
  }
  // Linux
  mkdirSync(join(stage, 'locales'), { recursive: true })
  for (const file of linuxRuntime) link(file, file)
  for (const file of readdirSync(join(sdk, 'locales'))) link('locales/' + file, 'locales/' + file)
  for (const [name, file] of Object.entries(notices)) link(file, name)
  const exe = join(stage, 'oip-native')
  rmSync(exe, { force: true })
  copyFileSync(join(release, 'oip-native'), exe)
  chmodSync(exe, 0o755)
}
