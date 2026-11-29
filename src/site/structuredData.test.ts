import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// The JSON-LD in every public page: it parses, names the page's own canonical URL, and carries no type
// that Google treats as a claim the page cannot back (ratings, reviews, FAQ, how-to).
const root = join(__dirname, '..', '..')
const pages = [
  'index.html',
  'plc/index.html',
  'privacy/index.html',
  'guides/index.html',
  'about/index.html',
  'plc-simulator/index.html',
  'structured-text-simulator/index.html',
  'ladder-logic-simulator/index.html',
  'compare/factory-io-alternative/index.html',
  'virtual-commissioning/index.html',
  'faq/index.html',
  'learn/plc-programming-at-home/index.html',
  'learn/free-plc-software-for-students/index.html',
  ...readdirSync(join(root, 'guides'), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => `guides/${d.name}/index.html`),
]
const ARTICLE = new Set(['TechArticle', 'AboutPage', 'WebPage', 'CollectionPage', 'LearningResource'])
const BANNED = new Set(['AggregateRating', 'Review', 'FAQPage', 'HowTo', 'Question'])

function blocks(html: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  for (const m of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    out.push(JSON.parse(m[1]) as Record<string, unknown>)
  }
  return out
}

function types(node: unknown, into: string[] = []): string[] {
  if (Array.isArray(node)) node.forEach((n) => types(n, into))
  else if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (k === '@type') into.push(...[v].flat().map(String))
      else types(v, into)
    }
  }
  return into
}

describe('structured data', () => {
  it('covers the landing, the PLC page, privacy, the topic pages, the FAQ, the learn pages and every guide', () => {
    expect(pages.length).toBeGreaterThanOrEqual(25)
  })

  for (const page of pages) {
    describe(page, () => {
      const html = readFileSync(join(root, page), 'utf8')
      const canonical = html.match(/<link rel="canonical" href="([^"]+)"/)?.[1]
      const found = blocks(html)

      it('has one JSON-LD block that parses', () => {
        expect(found).toHaveLength(1)
        expect(found[0]!['@context']).toBe('https://schema.org')
      })

      it('names its canonical URL', () => {
        expect(canonical).toMatch(/^https:\/\/www\.openindustryproject\.org\//)
        const graph = found[0]!['@graph'] as Array<Record<string, unknown>>
        const main = graph.find((n) => n.url === canonical)
        expect(main, 'a node whose url is the canonical').toBeDefined()
        const crumbs = graph.find((n) => n['@type'] === 'BreadcrumbList')
        if (page !== 'index.html') {
          const items = crumbs!.itemListElement as Array<{ item: string }>
          expect(items[0]!.item).toBe('https://www.openindustryproject.org/')
          expect(items.at(-1)!.item).toBe(canonical)
        }
      })

      it('credits the organization on every article-type node, with an image', () => {
        const graph = found[0]!['@graph'] as Array<Record<string, unknown>>
        const org = { '@id': 'https://www.openindustryproject.org/#org' }
        for (const n of graph.filter((g) => ARTICLE.has(String(g['@type'])))) {
          expect(n.author).toEqual(org)
          expect(n.publisher).toEqual(org)
          expect(String(n.image)).toMatch(/^https:\/\/www\.openindustryproject\.org\/.+\.(jpg|png|webp)$/)
        }
      })

      it('uses no banned type', () => {
        expect(types(found).filter((t) => BANNED.has(t))).toEqual([])
      })
    })
  }
})
