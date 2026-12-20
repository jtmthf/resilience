import { array, assert, property, string } from 'fast-check'
import { describe, it } from 'vitest'
import { joinTokens } from '../src/index.js'

interface ReplayEnvironment {
  readonly FAST_CHECK_REPLAY_SEED?: string
  readonly FAST_CHECK_REPLAY_PATH?: string
}

function readReplayOptions() {
  const env = (globalThis as { process?: { env?: ReplayEnvironment } }).process?.env ?? {}
  const seed = env.FAST_CHECK_REPLAY_SEED
  const path = env.FAST_CHECK_REPLAY_PATH
  if (seed === undefined && path === undefined) {
    return {}
  }
  if (seed === undefined || path === undefined || !/^-?\d+$/.test(seed)) {
    throw new Error(
      'Set both FAST_CHECK_REPLAY_SEED (an integer) and FAST_CHECK_REPLAY_PATH to replay a failing property case.',
    )
  }
  return { seed: Number(seed), path }
}

const replayOptions = readReplayOptions()

describe('joinTokens properties', () => {
  it('ignores surrounding whitespace and blank tokens', async () => {
    await assert(
      property(array(string({ maxLength: 8 }), { maxLength: 8 }), (tokens) => {
        const padded = tokens.map((token) => ` \t${token}\n `)
        return (
          joinTokens(padded) === joinTokens(tokens) &&
          joinTokens([...tokens, '  \t\n ']) === joinTokens(tokens)
        )
      }),
      replayOptions,
    )
  })
})
