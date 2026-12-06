#!/usr/bin/env node
// Checks that a pull request description fills in every section of .github/PULL_REQUEST_TEMPLATE.md.
// Reads the description from the PR_BODY environment variable, prints the title of each section that is missing
// or empty, one per line, and exits 1 when there is one. Run by .github/workflows/pr-template.yml.
//
// The sections are the template's own `##` headings, so a section added to the template is checked without an
// edit here. A section counts as filled when it holds a line the template does not: the template's comments and
// its checkboxes, ticked or not, are not an answer.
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

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const empty = emptySections(process.env.PR_BODY ?? '', readFileSync(TEMPLATE, 'utf8'))
  for (const title of empty) console.log(title)
  process.exit(empty.length > 0 ? 1 : 0)
}
