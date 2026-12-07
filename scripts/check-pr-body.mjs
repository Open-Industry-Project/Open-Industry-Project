#!/usr/bin/env node
// Checks a pull request description. Reads it from the PR_BODY environment variable, prints one line for each
// problem, and exits 1 when there is one. Run by .github/workflows/pr-template.yml.
//
// It checks two things:
// - Every section of .github/PULL_REQUEST_TEMPLATE.md is filled in. The sections are the template's own `##`
//   headings, so a section added to the template is checked without an edit here. A section counts as filled when
//   it holds a line the template does not: the template's comments and its checkboxes, ticked or not, are not an
//   answer.
// - A pull request that changes an expectation an existing test held says why, on a `Test change: <reason>` line.
//   This runs only when PR_FILES names a file listing the pull request's changed files, one JSON object a line
//   with the `filename`, `status`, `deletions` and `patch` GitHub's "list pull request files" gives.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const TEMPLATE = new URL('../.github/PULL_REQUEST_TEMPLATE.md', import.meta.url)

const HEADING = /^#{1,6}\s+(.*?)\s*#*$/
const RULE = /^(-{3,}|\*{3,}|_{3,})$/

const titleKey = (title) => title.toLowerCase().replace(/\s+/g, ' ')
/** A ticked checkbox compares equal to the template's unticked one. */
const lineKey = (line) => line.replace(/^([-*+]\s*)\[[xX]\]/, '$1[ ]').toLowerCase()

function textLines(text) {
  return text
    .replace(/<!--[\s\S]*?(-->|$)/g, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
}

/**
 * The lines under each heading in `titles`, by title key. A section ends at the next of those headings or at a
 * horizontal rule, so a sub-heading a contributor adds stays inside its section.
 */
function sectionLines(text, titles) {
  const sections = new Map()
  let current = null
  for (const line of textLines(text)) {
    const heading = HEADING.exec(line)
    const key = heading ? titleKey(heading[1]) : null
    if (key !== null && titles.has(key)) {
      current = sections.get(key) ?? []
      sections.set(key, current)
    } else if (RULE.test(line)) {
      current = null
    } else if (current) {
      current.push(line)
    }
  }
  return sections
}

/** The titles of the template's sections that `body` leaves out or leaves as the template had them. */
export function emptySections(body, template) {
  const titles = []
  for (const line of textLines(template)) {
    const heading = /^##\s+(.*?)\s*#*$/.exec(line)
    if (heading) titles.push(heading[1])
  }
  const keys = new Set(titles.map(titleKey))
  const inTemplate = sectionLines(template, keys)
  const inBody = sectionLines(body, keys)
  return titles.filter((title) => {
    const key = titleKey(title)
    const given = new Set((inTemplate.get(key) ?? []).map(lineKey))
    return !(inBody.get(key) ?? []).some((line) => !given.has(lineKey(line)))
  })
}

/** Unit tests, node tests and the e2e scripts. */
const TEST_CODE = /(\.test\.(ts|tsx|cjs|mjs|js)$)|(^e2e\/verify-[^/]+\.mjs$)/
/** Recorded results a test compares against. Any line taken out of one is a changed expectation. */
const RECORDED = /(^test-corpus\/)|(\/__snapshots__\/)|(\.snap$)/
/** A removed line that held an assertion. */
const ASSERTION = /\bexpect\s*\(|\bassert\b|\.to[A-Z]\w*\(|\bcheck\s*\(|\bfail\s*\(/
/** An added line that turns a test off. */
const TURNED_OFF = /\b(it|test|describe)\.(skip|todo|fails|skipIf)\s*\(|\bx(it|test|describe)\s*\(/

/**
 * The files of a pull request that change what an existing test expects: a removed or edited assertion, a test
 * turned off, a deleted test file, or a line taken out of a recorded result. A new test file is not one, and
 * neither is an edit that only adds lines or only touches setup. A file GitHub gives no patch for (too large, or
 * binary) counts when it lost lines, since the lines cannot be read.
 */
export function changedExpectations(files) {
  const changed = []
  for (const file of files) {
    const name = file.filename ?? ''
    if (file.status === 'added' || file.status === 'copied') continue
    const code = TEST_CODE.test(name)
    if (!code && !RECORDED.test(name)) continue
    if (file.status === 'removed') {
      changed.push(name)
      continue
    }
    if (typeof file.patch !== 'string') {
      if ((file.deletions ?? 0) > 0) changed.push(name)
      continue
    }
    const lines = file.patch.split('\n')
    const removed = lines.filter((line) => line.startsWith('-') && !line.startsWith('---'))
    const added = lines.filter((line) => line.startsWith('+') && !line.startsWith('+++'))
    const hit = code
      ? removed.some((line) => ASSERTION.test(line)) || added.some((line) => TURNED_OFF.test(line))
      : removed.length > 0
    if (hit) changed.push(name)
  }
  return changed
}

/** The reason on the description's `Test change:` line, or '' when there is none or it is still the placeholder. */
export function testChangeReason(body) {
  for (const line of textLines(body)) {
    const match = /^(?:[-*+]\s*)?\**test change\**\s*:\**\s*(.*)$/i.exec(line)
    if (!match) continue
    const reason = match[1].trim()
    if (reason !== '' && !/^<.*>$/.test(reason)) return reason
  }
  return ''
}

/** One line for each thing the description has to fix. `files` is null when the changed files are not known. */
export function problems(body, template, files) {
  const lines = emptySections(body, template).map((title) => `The "${title}" section is missing or empty.`)
  const changed = files ? changedExpectations(files) : []
  if (changed.length > 0 && testChangeReason(body) === '') {
    const shown = changed.slice(0, 5).map((name) => `\`${name}\``)
    if (changed.length > shown.length) shown.push(`${changed.length - shown.length} more`)
    lines.push(
      `This changes what existing tests expect (${shown.join(', ')}). Add a line "Test change: <reason>" that says why the old expectation was wrong.`,
    )
  }
  return lines
}

function readFiles(path) {
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = process.env.PR_FILES ? readFiles(process.env.PR_FILES) : null
  const found = problems(process.env.PR_BODY ?? '', readFileSync(TEMPLATE, 'utf8'), files)
  for (const line of found) console.log(line)
  process.exit(found.length > 0 ? 1 : 0)
}
