import { test } from 'vitest'
import { joinTokens } from '../src/index.js'

test('token normalization', async ({ bench }) => {
  const tokens = [' hello ', 'WORLD', '', ' mixed CASE  tokens ', 'final']
  await bench.compare(
    bench('join only', () => tokens.join(' ')),
    bench('joinTokens', () => joinTokens(tokens)),
  )
})
