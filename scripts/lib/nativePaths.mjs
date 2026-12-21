import { join, resolve } from 'node:path'

// An isolated build can stay open while the standard package is rebuilt.
export const nativePlc = process.env.OIP_NATIVE_PLC !== '0'
export const isolatedPlc = process.env.OIP_NATIVE_PLC === '1'
export const releaseFolder = isolatedPlc ? 'desktop-plc' : 'desktop'
export const nativeBinaryName = process.platform === 'win32'
  ? 'oip-native.exe'
  : process.platform === 'darwin'
    ? 'Open Industry Project.app/Contents/MacOS/oip-native'
    : 'oip-native'
export const nativeExe = resolve(process.env.OIP_NATIVE_EXE ??
  join(import.meta.dirname, '../../apps/native/target', releaseFolder, nativeBinaryName))
