// llms-full.txt (scripts/lib/llms-full.mjs): page text as plain Markdown, one block per html input except the app shell.
import { describe, expect, it } from 'vitest'
// @ts-expect-error - a plain .mjs build helper, untyped
const { llmsFullText, pageText, titleOf } = (await import('../../scripts/lib/llms-full.mjs')) as {
  llmsFullText: (inputs: Record<string, string>, opts?: { root?: string; read?: (p: string) => string }) => string
  pageText: (html: string) => string
  titleOf: (html: string) => string
}

const html = `<!doctype html><html><head><title>Seal-in &amp; timers | Open Industry Project</title>
<style>.x{color:red}</style><script>var hidden = 1</script></head>
<body><header class="nav"><nav><a href="/">Home</a></nav></header>
<main><h1>A seal-in</h1><p class="lede">Keeps a <a href="/x/">motor</a> running.</p></main>
<section><h2>Steps</h2><ul><li>Press <b>Start</b></li><li>Press Stop</li></ul>
<pre class="code"><code>Motor := (Start OR Motor) AND NOT Stop;
IF a &lt; b THEN x := 1; END_IF;</code></pre>
<table><tr><th>Price</th><td>Free</td></tr></table></section>
<footer class="site"><p>Footer words</p></footer></body></html>`

describe('llms-full', () => {
  it('reads the title', () => {
    expect(titleOf(html)).toBe('Seal-in & timers | Open Industry Project')
  })

  it('writes headings, list items and a code fence, and drops the chrome', () => {
    const text = pageText(html)
    expect(text).toContain('# A seal-in')
    expect(text).toContain('Keeps a motor running.')
    expect(text).toContain('## Steps')
    expect(text).toContain('- Press Start\n- Press Stop')
    expect(text).toContain('```\nMotor := (Start OR Motor) AND NOT Stop;\nIF a < b THEN x := 1; END_IF;\n```')
    expect(text).toContain('Price | Free')
    for (const gone of ['Home', 'Footer words', 'hidden', 'color:red']) expect(text).not.toContain(gone)
  })

  it('prefixes each page with its title and url and skips the app shell', () => {
    const pages: Record<string, string> = { 'a/index.html': html, 'app/index.html': '<html><title>App</title><body>canvas</body></html>' }
    const out = llmsFullText({ a: 'a/index.html', app: 'app/index.html' }, { read: (p) => pages[p]! })
    expect(out.startsWith('# Seal-in & timers | Open Industry Project\nURL: https://www.openindustryproject.org/a/\n')).toBe(true)
    expect(out).not.toContain('canvas')
  })

  it('orders pages by path and separates them', () => {
    const one = (t: string) => `<html><title>${t}</title><body><p>${t} text</p></body></html>`
    const pages: Record<string, string> = { 'b/index.html': one('B'), 'a/index.html': one('A') }
    const out = llmsFullText({ b: 'b/index.html', a: 'a/index.html' }, { read: (p) => pages[p]! })
    expect(out.indexOf('# A\n')).toBeLessThan(out.indexOf('# B\n'))
    expect(out).toContain('\n---\n')
  })
})
