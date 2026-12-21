#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import console from 'node:console'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import { createServer } from './lib/cliVite.mjs'

const [file, flag, list, extra] = process.argv.slice(2)
if (!file || flag !== '--types' || !list || extra !== undefined) {
  console.error('Usage: npm run --silent specialize-st -- <library.st> --types INT,DINT,ANY_REAL')
  process.exitCode = 2
} else {
  const vite = await createServer({ root: fileURLToPath(new URL('..', import.meta.url)), logLevel: 'error' })
  try {
    const { specializeFunctions } = await vite.ssrLoadModule('/src/plc/rustCompilerWasm.ts')
    console.log(specializeFunctions(readFileSync(file, 'utf8'), list.split(',')))
  } catch (e) {
    console.error(e.message)
    process.exitCode = 1
  } finally {
    await vite.close()
  }
}
