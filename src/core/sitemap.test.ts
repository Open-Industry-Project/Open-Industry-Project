// The generated sitemap (scripts/lib/sitemap.mjs): every html input of vite.config.ts except the app shell.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
// @ts-expect-error - a plain .mjs build helper, untyped
const { pageUrl, sitemapXml } = (await import('../../scripts/lib/sitemap.mjs')) as {
  pageUrl: (p: string) => string
  sitemapXml: (inputs: Record<string, string>, opts?: { root?: string; lastmod?: (p: string) => string | undefined }) => string
}

const config = readFileSync(new URL('../../vite.config.ts', import.meta.url), 'utf8')
const inputs: Record<string, string> = {}
for (const m of config.matchAll(/^\s+(\w+): entry\('\.\/([^']+\.html)'\),?\r?$/gm)) inputs[m[1]!] = m[2]!

describe('sitemap', () => {
  const xml: string = sitemapXml(inputs, { lastmod: (p: string) => (p === 'index.html' ? '2026-01-02' : undefined) })
  const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]!)

  it('finds the html inputs in vite.config.ts', () => {
    expect(Object.keys(inputs).length).toBeGreaterThan(10)
    expect(inputs.app).toBe('app/index.html')
  })

  it('lists every html input except the app shell', () => {
    const want = Object.entries(inputs).filter(([k]) => k !== 'app').map(([, p]) => pageUrl(p))
    expect([...locs].sort()).toEqual([...want].sort())
    expect(locs).not.toContain('https://www.openindustryproject.org/app/')
  })

  it('uses absolute https www urls with a trailing slash', () => {
    for (const l of locs) expect(l).toMatch(/^https:\/\/www\.openindustryproject\.org\/([\w-]+\/)*$/)
    expect(locs).toContain('https://www.openindustryproject.org/')
    expect(locs).toContain('https://www.openindustryproject.org/guides/modbus/')
  })

  it('writes lastmod only when known, with no priority or changefreq', () => {
    expect(xml).toContain('<lastmod>2026-01-02</lastmod>')
    expect(xml.match(/<lastmod>/g)).toHaveLength(1)
    expect(xml).not.toMatch(/priority|changefreq/)
  })

  it('is well formed', () => {
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">')).toBe(true)
    expect(xml.trimEnd().endsWith('</urlset>')).toBe(true)
    expect(xml.match(/<url>/g)).toHaveLength(locs.length)
    expect(xml.match(/<\/url>/g)).toHaveLength(locs.length)
    expect(xml.replace(/<\?xml[^>]*\?>/, '')).not.toMatch(/&(?!amp;|lt;|gt;)/)
  })
})
