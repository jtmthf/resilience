import { describe, expect, it } from 'vitest'
import { summarizeTokens } from '../src/index.js'

const rounds = 25
const concurrentTasks = 64

async function yieldMicrotasks(count: number): Promise<void> {
  for (let step = 0; step < count; step += 1) {
    await Promise.resolve()
  }
}

describe('summarizeTokens concurrency stress', () => {
  it('returns independent summaries for overlapping asynchronous work', async () => {
    let completed = 0

    for (let round = 0; round < rounds; round += 1) {
      const tasks = Array.from({ length: concurrentTasks }, (_, index) => {
        const tokens = [` round ${round} `, `TASK ${index}`]
        const expected = `[Round ${round} Task ${index}]`

        return (async () => {
          await yieldMicrotasks((round + index) % 4)
          const result = summarizeTokens(tokens)
          completed += 1
          return { index, expected, result }
        })()
      })

      const results = await Promise.all(tasks)
      expect(results.map(({ index }) => index)).toEqual(
        Array.from({ length: concurrentTasks }, (_, index) => index),
      )
      for (const { expected, result } of results) {
        expect(result).toBe(expected)
      }
    }

    expect(completed).toBe(rounds * concurrentTasks)
  })
})
