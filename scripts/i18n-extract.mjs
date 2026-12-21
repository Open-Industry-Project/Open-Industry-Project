#!/usr/bin/env node
// Extracts every declared i18n message (`MessageId -> English source`) from src/ into sorted JSON.
// Usage: node scripts/i18n-extract.mjs [--missing fr] [--out path/to/catalog.json]
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { extractCatalog, localeCatalog } from './lib/i18nCatalog.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const catalog = extractCatalog(root)
const missing = process.argv.indexOf('--missing')
let obj
if (missing >= 0) {
  const tag = process.argv[missing + 1]
  const dir = join(root, 'src/editor/locales')
  const file = `locale-${tag}.json`
  if (!readdirSync(dir).includes(file)) throw Error('Use --missing with a shipped language tag such as fr or pt-BR.')
  const dict = JSON.parse(readFileSync(join(dir, file), 'utf8'))
  obj = Object.fromEntries([...localeCatalog(catalog, tag)].filter(([id]) => !Object.hasOwn(dict, id)))
} else {
  obj = Object.fromEntries(catalog)
}
const json = `${JSON.stringify(obj, null, 2)}\n`

const outIdx = process.argv.indexOf('--out')
if (outIdx >= 0 && process.argv[outIdx + 1]) {
  writeFileSync(process.argv[outIdx + 1], json, 'utf8')
  console.log(`Extracted ${Object.keys(obj).length} messages to ${process.argv[outIdx + 1]}`)
} else {
  process.stdout.write(json)
}
