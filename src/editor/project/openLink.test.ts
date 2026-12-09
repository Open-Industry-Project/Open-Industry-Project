import { describe, expect, it } from 'vitest'
import { linkedProjectName, linkedProjectUrl } from './openLink'

const APP = 'https://www.example.org/app/?open=x'
const href = (raw: string, app = APP): string | null => linkedProjectUrl(raw, app)?.href ?? null

describe('a link that opens a project file', () => {
  it('downloads from https, from the app itself, and from this computer', () => {
    expect(href('https://files.example.com/lessons/divert.oip')).toBe('https://files.example.com/lessons/divert.oip')
    // relative to the app: a file the site itself serves
    expect(href('/examples/line.oip')).toBe('https://www.example.org/examples/line.oip')
    expect(href('http://localhost:8080/line.oip')).toBe('http://localhost:8080/line.oip')
    expect(href('http://127.0.0.1:8080/line.oip')).toBe('http://127.0.0.1:8080/line.oip')
    // the app served over http on this computer may name its own files
    expect(href('/line.oip', 'http://localhost:5173/app/')).toBe('http://localhost:5173/line.oip')
  })

  it('refuses every other address', () => {
    expect(href('http://files.example.com/divert.oip')).toBeNull()
    expect(href('ftp://files.example.com/divert.oip')).toBeNull()
    expect(href('javascript:alert(1)')).toBeNull()
    expect(href('data:application/zip;base64,UEsDBA==')).toBeNull()
    expect(href('blob:https://www.example.org/1234')).toBeNull()
    expect(href('file:///C:/line.oip')).toBeNull()
    expect(href('https://')).toBeNull()
  })

  it('refuses an address with a user name, which reads as one host and goes to another', () => {
    expect(href('https://www.example.org@files.example.com/divert.oip')).toBeNull()
    expect(href('https://user:pass@files.example.com/divert.oip')).toBeNull()
  })

  it('names the project by the file the address ends in', () => {
    const name = (raw: string): string => linkedProjectName(new URL(raw))
    expect(name('https://files.example.com/lessons/Divert%20logic.oip?v=2#top')).toBe('Divert logic.oip')
    expect(name('https://files.example.com/lessons/')).toBe('lessons')
    expect(name('https://files.example.com/')).toBe('project.oip')
    expect(name('https://files.example.com/100%.oip')).toBe('100%.oip')
  })
})
