// The sitemap is built from the HTML inputs of the vite build, so a new page is listed without a second edit.
import { execFileSync } from 'node:child_process'
import { relative } from 'node:path'

export const SITE = 'https://www.openindustryproject.org'

/** the editor shell: a canvas with no text to index, so it stays out of the sitemap */
const EXCLUDED = new Set(['app'])

/** `guides/modbus/index.html` -> `https://www.openindustryproject.org/guides/modbus/` */
export function pageUrl(htmlPath) {
  const dir = htmlPath.split('\\').join('/').replace(/^\.\//, '').replace(/index\.html$/, '')
  return `${SITE}/${dir}`
}

/**
 * The date of the last commit that touched the file, or undefined when git or the history is missing.
 * A shallow clone (CI's default checkout) holds one commit, which would stamp every page with that
 * commit's date, so it gives no dates at all.
 */
export function gitLastmod(file, cwd) {
  return gitDate(['log', '-1', '--format=%cs', '--', file], cwd, false)
}

/** The date of the commit that added the file: undefined for a new uncommitted file, a shallow clone or no git. */
export function gitFirstDate(file, cwd) {
  return gitDate(['log', '--diff-filter=A', '--format=%cs', '--', file], cwd, true)
}

function gitDate(args, cwd, last) {
  try {
    const shallow = execFileSync('git', ['rev-parse', '--is-shallow-repository'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    if (shallow !== 'false') return undefined
    const lines = execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('\n')
    const out = last ? lines[lines.length - 1] : lines[0]
    return /^\d{4}-\d{2}-\d{2}$/.test(out) ? out : undefined
  } catch {
    return undefined
  }
}

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/**
 * @param {Record<string, string>} inputs  vite's rollup input map: name -> html path (relative to `root`, or absolute)
 * @param {{ root?: string, lastmod?: (relPath: string) => string | undefined }} [opts]
 */
export function sitemapXml(inputs, opts = {}) {
  const { root, lastmod = (p) => gitLastmod(p, root) } = opts
  const rels = Object.entries(inputs)
    .filter(([name]) => !EXCLUDED.has(name))
    .map(([, p]) => (root ? relative(root, p) : p).split('\\').join('/'))
    .sort()
  const urls = rels.map((rel) => {
    const d = lastmod(rel)
    return `  <url>\n    <loc>${esc(pageUrl(rel))}</loc>\n${d ? `    <lastmod>${d}</lastmod>\n` : ''}  </url>`
  })
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`
}
