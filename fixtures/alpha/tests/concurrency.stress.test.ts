import { describe, it } from 'vitest'
import { runStressHarness } from '../../stress-harness.js'
import { joinTokens } from '../src/index.js'

describe('joinTokens concurrency stress', () => {
  it('returns independent results for overlapping asynchronous work', async () => {
    await runStressHarness({
      label: 'alpha',
      operation: joinTokens,
      expectedFor: (round, index) => `Round ${round} Task ${index}`,
    })
  })
})
