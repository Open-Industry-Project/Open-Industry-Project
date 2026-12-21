import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const cwd = fileURLToPath(new URL('../../', import.meta.url))

/** The browser, a headless recording and its replay must identify the same checkout. */
export function buildId() {
  try {
    const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd, encoding: 'utf8' }).trim()
    const dirty = execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8' }).trim().length > 0
    return dirty ? sha + '+dirty' : sha
  } catch {
    return 'unknown'
  }
}

/** Commit timestamp in unix seconds, or 0 without git. Used to order builds and format CalVer dates. */
export function buildTime() {
  try {
    return Number(execFileSync('git', ['show', '-s', '--format=%ct', 'HEAD'], { cwd, encoding: 'utf8' }).trim()) || 0
  } catch {
    return 0
  }
}

/** Unpadded UTC CalVer date (`YYYY.M.D`) from unix seconds, or empty when unknown. */
export function calVerDate(time) {
  if (!(time > 0)) return ''
  const d = new Date(time * 1000)
  return `${d.getUTCFullYear()}.${d.getUTCMonth() + 1}.${d.getUTCDate()}`
}

/** Format a rolling CalVer build version (`YYYY.M.D+<sha>`), keeping valid SemVer 2.0 build metadata. */
export function formatBuildVersion(id, time) {
  const date = calVerDate(time)
  const meta = id && id !== 'unknown' ? id.replaceAll('+', '.') : ''
  if (date && meta) return `${date}+${meta}`
  if (date) return date
  return meta ? `0.0.0+${meta}` : '0.0.0-dev'
}

/** Current checkout's rolling CalVer build version (`YYYY.M.D+<sha>`). */
export function buildVersion() {
  return formatBuildVersion(buildId(), buildTime())
}

/** Numeric CalVer for OS binary metadata: 3 parts (`YYYY.M.D`) or 4 (`YYYY.M.D.<rev>`). */
export function numericBuildVersion(parts = 4, time = buildTime(), build = process.env.GITHUB_RUN_NUMBER ?? '0') {
  const date = calVerDate(time) || '0.0.0'
  if (parts === 3) return date
  const rev = Number(build)
  const n = Number.isInteger(rev) && rev >= 0 && rev <= 65535 ? rev : 0
  return `${date}.${n}`
}
