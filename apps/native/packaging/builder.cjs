// electron-builder's settings for the installers of the Rust app. scripts/native-installer.mjs hands it a finished
// folder (`--prepackaged`), so no Electron is downloaded or shipped.
//
// The app replaces the Electron one through that app's own updater. appId, name, productName, the artifact names,
// the feed and the publisher must therefore stay what they were: the installer finds the earlier copy by them.
const { join } = require('node:path')

const sign = process.env.OIP_INSTALLER_SIGN === '1'

module.exports = {
  appId: 'org.openindustryproject.simulator',
  productName: 'Open Industry Project',
  copyright: 'Copyright (c) Automation Standard LLC and Contributors',
  // electron-builder asks for a version even when it packs no Electron. Nothing reads it.
  electronVersion: '45.5.0',
  extraMetadata: {
    name: 'open-industry-project',
    productName: 'Open Industry Project',
    desktopName: 'open-industry-project.desktop',
    version: process.env.OIP_INSTALLER_VERSION,
  },
  directories: { output: process.env.OIP_INSTALLER_OUT, buildResources: __dirname },
  npmRebuild: false,
  publish: [{ provider: 'generic', url: 'https://downloads.openindustryproject.org/desktop/' }],
  protocols: [{ name: 'Open Industry Project link', schemes: ['openindustry'] }],
  fileAssociations: [
    {
      ext: 'oip', name: 'OpenIndustryProject.Project', description: 'Open Industry Project',
      mimeType: 'application/x-open-industry-project', role: 'Editor',
    },
    {
      ext: 'oippart', name: 'OpenIndustryProject.Part', description: 'Open Industry Project part',
      mimeType: 'application/x-open-industry-project-part', role: 'Editor',
    },
  ],
  win: {
    target: 'nsis',
    icon: join(__dirname, '../oip-logo.ico'),
    signtoolOptions: {
      publisherName: 'Automation Standard LLC',
      signingHashAlgorithms: ['sha256'],
      ...(sign && { sign: join(__dirname, 'sign.cjs') }),
    },
  },
  nsis: {
    oneClick: true,
    perMachine: false,
    // Only an update of an all-users copy would use it, and such a copy does not update itself.
    packElevateHelper: false,
    include: join(__dirname, 'installer.nsh'),
    artifactName: 'Open-Industry-Project-Setup-${version}.${ext}',
  },
  linux: {
    target: ['AppImage', 'deb'],
    category: 'Development',
    icon: join(__dirname, '../../../public/icons/pwa-512x512.png'),
    executableName: 'open-industry-project',
    maintainer: 'Open Industry Project <support@openindustryproject.org>',
    syncDesktopName: true,
    synopsis: 'Industrial automation simulator: conveyors, robots and PLCs',
    description: 'Build production lines, robot cells and machines from real parts, wire their sensors and actuators to a PLC program, and run them in a physics simulation.',
  },
  // No --no-sandbox, which electron-builder would pass by default.
  appImage: { artifactName: 'Open-Industry-Project-${version}.${ext}', executableArgs: [] },
  deb: {
    artifactName: 'open-industry-project_${version}_${arch}.${ext}',
    // What libcef.so and the window need. electron-builder's own list is Electron's. Ubuntu 24.04 renamed some.
    depends: [
      'libnss3', 'libnspr4', 'libatk1.0-0t64 | libatk1.0-0', 'libatk-bridge2.0-0t64 | libatk-bridge2.0-0',
      'libcups2t64 | libcups2', 'libdrm2', 'libxkbcommon0', 'libxkbcommon-x11-0', 'libxcomposite1', 'libxdamage1',
      'libxfixes3', 'libxrandr2', 'libgbm1', 'libasound2t64 | libasound2', 'libpango-1.0-0', 'libcairo2', 'xdg-utils',
    ],
  },
}
