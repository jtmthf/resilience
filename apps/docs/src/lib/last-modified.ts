import { execFileSync } from 'node:child_process'

/**
 * When a page last changed. Undefined if the checkout cannot tell, because a shallow one would
 * report the same wrong day for every page. Vercel needs VERCEL_DEEP_CLONE=true.
 */
export function lastModified(path: string): Date | undefined {
  try {
    const git = (...parameters: string[]): string =>
      execFileSync('git', parameters, { encoding: 'utf8', stdio: 'pipe' }).trim()
    if (git('rev-parse', '--is-shallow-repository') !== 'false') return undefined
    const date = git('log', '-1', '--format=%cI', '--', path)
    return date === '' ? undefined : new Date(date)
  } catch {
    return undefined
  }
}
