import { joinTokens } from '@fixture/alpha'
import { test } from 'vitest'
import { summarizeTokens } from '../src/index.js'

test('summary overhead', async ({ bench }) => {
  const tokens = [' hello ', 'WORLD', '', ' mixed CASE  tokens ', 'final']
  await bench.compare(
    bench('joinTokens', () => joinTokens(tokens)),
    bench('summarizeTokens', () => summarizeTokens(tokens)),
  )
})
