const alpha = await import('@fixture/alpha')
const beta = await import('@fixture/beta')

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(
      `${label}: expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`,
    )
  }
}

assertEqual(alpha.joinTokens([' hello ', 'WORLD']), 'Hello World', 'alpha public entry point')
assertEqual(
  beta.summarizeTokens([' hello ', 'WORLD']),
  '[Hello World]',
  'beta public entry point resolves alpha from the packed installation',
)

const undeclaredEntryPoints = [
  '@fixture/alpha/internal',
  '@fixture/alpha/src/internal.ts',
  '@fixture/alpha/dist/index.js',
  '@fixture/beta/internal',
  '@fixture/beta/src/internal.ts',
  '@fixture/beta/dist/index.js',
]

for (const specifier of undeclaredEntryPoints) {
  try {
    await import(specifier)
  } catch {
    continue
  }
  throw new Error(`${specifier} should not be accessible from a packed installation`)
}

console.log('Packed consumer runtime checks passed.')
