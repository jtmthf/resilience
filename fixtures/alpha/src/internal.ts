export function normalizeToken(token: string): string {
  const trimmed = token.trim()
  if (trimmed.length === 0) {
    return ''
  }

  return `${trimmed[0]?.toUpperCase() ?? ''}${trimmed.slice(1).toLowerCase()}`
}
