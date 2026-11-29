// llms-full.txt: the text of every content page in one file, so a language model can read the site in one request.
// Built from the HTML inputs of the vite build, like the sitemap, so a new page is included without a second edit.
import { readFileSync } from 'node:fs'
import { relative } from 'node:path'
import { pageUrl } from './sitemap.mjs'

/** the editor shell has no text to read */
const EXCLUDED = new Set(['app'])

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '(c)', mdash: '-', ndash: '-', hellip: '...' }

const decode = (s) =>
  s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m)

const stripTags = (s) => s.replace(/<[^>]+>/g, '')

/** `<title>` text without the site suffix the pages share */
export function titleOf(html) {
  const t = html.match(/<title>([\s\S]*?)<\/title>/i)?.[1] ?? ''
  return decode(t).trim()
}

/**
 * The page's text as plain Markdown-like lines. It drops the head, scripts, styles, the site nav and the footer,
 * writes headings as `#`, list items as `-` and a code block as a fence, and keeps the rest as paragraphs.
 * A page's `<main>` often holds only its heading and lead, so the text is read from the whole body.
 */
export function pageText(html) {
  let s = html.match(/<body[^>]*>([\s\S]*)<\/body>/i)?.[1] ?? html
  s = s
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|svg|noscript|template)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<(header|nav|footer)\b[\s\S]*?<\/\1>/gi, '')
  const blocks = []
  s = s.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, code) => {
    blocks.push(decode(stripTags(code)).replace(/\s+$/, ''))
    return `\n\n@@CODE${blocks.length - 1}@@\n\n`
  })
  s = s
    .replace(/<a\b[^>]*class="btn[^>]*>[\s\S]*?<\/a>/gi, '')
    .replace(/\s+/g, ' ')
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, n, t) => `\n\n${'#'.repeat(Number(n))} ${stripTags(t)}\n\n`)
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<(td|th)\b[^>]*>/gi, ' ')
    .replace(/<\/(td|th)>/gi, ' | ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(p|div|section|ul|ol|tr|table|dl|dt|dd|figure|figcaption|main|article|aside|details|summary)\b[^>]*>/gi, '\n\n')
  s = decode(stripTags(s))
  s = s
    .split('\n')
    .map((l) => l.replace(/[ \t]+/g, ' ').replace(/(\s*\|)+\s*$/, '').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return s.replace(/@@CODE(\d+)@@/g, (_, i) => '```\n' + blocks[Number(i)] + '\n```')
}

/**
 * @param {Record<string, string>} inputs  vite's rollup input map: name -> html path (relative to `root`, or absolute)
 * @param {{ root?: string, read?: (path: string) => string }} [opts]
 */
export function llmsFullText(inputs, opts = {}) {
  const { root, read = (p) => readFileSync(p, 'utf8') } = opts
  const entries = Object.entries(inputs)
    .filter(([name]) => !EXCLUDED.has(name))
    .map(([, p]) => ({ file: p, rel: (root ? relative(root, p) : p).split('\\').join('/') }))
    .sort((a, b) => a.rel.localeCompare(b.rel))
  const docs = entries.map(({ file, rel }) => {
    const html = read(file)
    return `# ${titleOf(html)}\nURL: ${pageUrl(rel)}\n\n${pageText(html)}\n`
  })
  return docs.join('\n---\n\n')
}
