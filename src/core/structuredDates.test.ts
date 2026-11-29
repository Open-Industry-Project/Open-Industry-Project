import { describe, expect, it } from 'vitest'

// @ts-expect-error - a plain .mjs build helper, untyped
const { stampStructuredDates } = (await import('../../scripts/lib/structured-dates.mjs')) as {
  stampStructuredDates: (html: string, dates: { published?: string; modified?: string }) => string
}
// @ts-expect-error - a plain .mjs build helper, untyped
const { gitFirstDate, gitLastmod } = (await import('../../scripts/lib/sitemap.mjs')) as {
  gitFirstDate: (file: string, cwd?: string) => string | undefined
  gitLastmod: (file: string, cwd?: string) => string | undefined
}

const ld = (graph: unknown[]): string =>
  `<head>\n    <script type="application/ld+json">\n${JSON.stringify({ '@context': 'https://schema.org', '@graph': graph }, null, 2)
    .split('\n')
    .map((l) => '    ' + l)
    .join('\n')}\n    </script>\n</head>`

const graphOf = (html: string): Array<Record<string, unknown>> =>
  (JSON.parse(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html)![1]!) as { '@graph': Array<Record<string, unknown>> })['@graph']

describe('stampStructuredDates', () => {
  const page = ld([{ '@type': 'TechArticle', headline: 'h' }, { '@type': 'BreadcrumbList' }, { '@type': 'Organization' }])

  it('stamps article-type nodes only', () => {
    const g = graphOf(stampStructuredDates(page, { published: '2026-01-02', modified: '2026-03-04' }))
    expect(g[0]).toMatchObject({ datePublished: '2026-01-02', dateModified: '2026-03-04' })
    expect(g[1]).not.toHaveProperty('dateModified')
    expect(g[2]).not.toHaveProperty('datePublished')
  })

  it('leaves out a date it does not have', () => {
    const g = graphOf(stampStructuredDates(page, { modified: '2026-03-04' }))
    expect(g[0]).toHaveProperty('dateModified')
    expect(g[0]).not.toHaveProperty('datePublished')
  })

  it('returns the page untouched without dates or without a block', () => {
    expect(stampStructuredDates(page, {})).toBe(page)
    expect(stampStructuredDates('<p>x</p>', { modified: '2026-03-04' })).toBe('<p>x</p>')
  })
})

describe('git dates', () => {
  it('first commit is not after the last, and a missing file has none', () => {
    const first = gitFirstDate('package.json')
    const last = gitLastmod('package.json')
    if (first && last) expect(first <= last).toBe(true)
    expect(gitFirstDate('no/such/file.html')).toBeUndefined()
  })
})
