// Dates in a page's JSON-LD come from git at build time, so they cannot go stale in the source.
const ARTICLE_TYPES = new Set(['TechArticle', 'AboutPage', 'WebPage', 'CollectionPage', 'LearningResource'])
const LD = /(<script type="application\/ld\+json">\n)([\s\S]*?)(\n\s*<\/script>)/

/**
 * Adds datePublished and dateModified to every article-type node of the page's JSON-LD block. A date that is
 * undefined (shallow clone, uncommitted file) is left out, since a wrong date is worse than none.
 * @param {string} html
 * @param {{ published?: string, modified?: string }} dates
 */
export function stampStructuredDates(html, { published, modified }) {
  if (!published && !modified) return html
  const m = LD.exec(html)
  if (!m) return html
  let data
  try {
    data = JSON.parse(m[2])
  } catch {
    return html
  }
  if (!Array.isArray(data['@graph'])) return html
  let touched = false
  for (const node of data['@graph']) {
    if (!ARTICLE_TYPES.has(node['@type'])) continue
    if (published) node.datePublished = published
    if (modified) node.dateModified = modified
    touched = true
  }
  if (!touched) return html
  const json = JSON.stringify(data, null, 2)
    .split('\n')
    .map((l) => '    ' + l)
    .join('\n')
  return html.replace(LD, () => m[1] + json + m[3])
}
