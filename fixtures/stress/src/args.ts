import { parseArgs } from 'node:util'

export interface Selection {
  readonly names: readonly string[]
  readonly seed: bigint | undefined
  readonly help: boolean
}

const MAX_SEED = (1n << 64n) - 1n

export function parseSeed(text: string): bigint {
  if (!/^[0-9]+$/.test(text)) {
    throw new RangeError(`Seed must be an unsigned 64-bit integer, received ${text}`)
  }
  const seed = BigInt(text)
  if (seed > MAX_SEED) {
    throw new RangeError(`Seed must be between 0 and ${MAX_SEED}, received ${text}`)
  }
  return seed
}

export function parseArguments(argv: readonly string[]): Selection {
  const { values, positionals } = parseArgs({
    args: [...argv],
    options: {
      seed: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true,
    strict: true,
  })
  return {
    names: positionals,
    seed: values.seed === undefined ? undefined : parseSeed(values.seed),
    help: values.help === true,
  }
}
