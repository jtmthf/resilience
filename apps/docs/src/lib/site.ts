export const siteName = 'Resilience'
export const siteDescription =
  'Time limits, retries and shared work for TypeScript, with a clear answer to what keeps running.'
export const repositoryUrl = 'https://github.com/jtmthf/resilience'

const host = process.env['VERCEL_PROJECT_PRODUCTION_URL']

/** Where the production site lives. Previews point their canonical links here too. */
export const siteUrl =
  process.env['SITE_URL'] ?? (host === undefined ? 'http://localhost:3000' : `https://${host}`)

export function absoluteUrl(path: string): string {
  return new URL(path, siteUrl).href
}
