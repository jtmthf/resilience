export const siteName = 'Resilience'
export const siteDescription =
  'Retries, timeouts, limits and shared calls for TypeScript, combined into one policy.'
export const repositoryUrl = 'https://github.com/jtmthf/resilience'

const host = process.env['VERCEL_PROJECT_PRODUCTION_URL']

/** Where the production site lives. Previews point their canonical links here too. */
export const siteUrl =
  process.env['SITE_URL'] ?? (host === undefined ? 'http://localhost:3000' : `https://${host}`)

export function absoluteUrl(path: string): string {
  return new URL(path, siteUrl).href
}
