import { describe, it } from 'vitest'
import { runStressHarness } from '../../stress-harness.js'
import { summarizeTokens } from '../src/index.js'

describe('summarizeTokens concurrency stress', () => {
  it('returns independent summaries for overlapping asynchronous work', async () => {
    await runStressHarness({
      label: 'beta',
      operation: summarizeTokens,
      expectedFor: (round, index) => `[Round ${round} Task ${index}]`,
    })
  })
})
