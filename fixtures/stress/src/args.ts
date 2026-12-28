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
  const names: string[] = []
  let seed: bigint | undefined
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === undefined || argument === '--') continue
    if (argument === '--help' || argument === '-h') return { names: [], seed, help: true }
    if (argument === '--seed') {
      if (seed !== undefined) throw new Error('--seed may only be given once')
      const value = argv[index + 1]
      if (value === undefined) throw new Error('--seed requires a value')
      seed = parseSeed(value)
      index += 1
      continue
    }
    if (argument.startsWith('--seed=')) {
      if (seed !== undefined) throw new Error('--seed may only be given once')
      seed = parseSeed(argument.slice('--seed='.length))
      continue
    }
    if (argument.startsWith('-')) throw new Error(`Unknown option ${argument}`)
    names.push(argument)
  }
  return { names, seed, help: false }
}
