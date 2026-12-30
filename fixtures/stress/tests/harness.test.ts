import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createSeededRandom } from '@resiliencejs/schedule/testing'
import { AsyncSignal } from '@resiliencejs/sync'
import { describe, expect, it } from 'vitest'
import { parseArguments, parseSeed } from '../src/args.ts'
import { runCli, type SavedFailure } from '../src/cli.ts'
import { executeWorkload, type Workload } from '../src/harness.ts'
import { createHeapGrowthCheck, createRetentionProbe, RETAINED_LIMIT } from '../src/retention.ts'
import { shuffledIndexes } from '../src/shuffle.ts'
import { FailureTrace } from '../src/trace.ts'
import { verifyRetained, verifySignalUsable } from '../src/verify.ts'
import './expose-gc.ts'

describe('stress arguments', () => {
  it('parses workload names and a seed override', () => {
    expect(parseArguments(['signal-waiters', '--seed', '18446744073709551615'])).toEqual({
      names: ['signal-waiters'],
      seed: 18_446_744_073_709_551_615n,
      help: false,
    })
    expect(parseArguments(['--seed=7']).seed).toBe(7n)
    expect(parseArguments(['--help']).help).toBe(true)
  })

  it.each(['', '-1', '1.5', '18446744073709551616', 'abc'])(
    'rejects the invalid seed %j',
    (text) => {
      expect(() => parseSeed(text)).toThrow(RangeError)
    },
  )

  it('rejects unknown options and missing seed values', () => {
    expect(() => parseArguments(['--unknown'])).toThrow(/--unknown/)
    expect(() => parseArguments(['--seed'])).toThrow(/--seed/)
  })
})

describe('seeded order', () => {
  it('replays the same permutation and covers every waiter once', () => {
    const first = shuffledIndexes(32, createSeededRandom(161n))
    const replay = shuffledIndexes(32, createSeededRandom(161n))
    const other = shuffledIndexes(32, createSeededRandom(162n))
    expect(first).toEqual(replay)
    expect(first).not.toEqual(other)
    expect([...first].sort((left, right) => left - right)).toEqual(
      Array.from({ length: 32 }, (_, index) => index),
    )
  })
})

describe('failure traces', () => {
  it('keeps a bounded tail of recorded actions', () => {
    const trace = new FailureTrace(3)
    for (let waiter = 1; waiter <= 5; waiter += 1) trace.record('interrupt', { waiter })
    expect(trace.length).toBe(5)
    expect(trace.entries()).toEqual([
      { step: 3, action: 'interrupt', values: { waiter: 3 } },
      { step: 4, action: 'interrupt', values: { waiter: 4 } },
      { step: 5, action: 'interrupt', values: { waiter: 5 } },
    ])
  })

  it('reports a replayable seed and the trace even when the workload does not await', async () => {
    const workload: Workload = {
      name: 'sample',
      description: 'A sample failure',
      minimum: 0,
      seed: 7n,
      async run({ seed, trace }): Promise<never> {
        trace.record('interrupt', { waiter: 1 })
        throw new Error(`failed at ${seed}`)
      },
    }
    const result = await executeWorkload(workload, { seed: 123n })
    expect(result.ok).toBe(false)
    expect(result.output).toContain('FAIL sample seed=123')
    expect(result.output).toContain('failed at 123')
    expect(result.output).toContain('  #1 interrupt waiter=1')
    expect(result.output).toContain('Replay: pnpm check:stress sample --seed 123')
  })

  it('reproduces the same failing report and trace from the same seed', async () => {
    const workload: Workload = {
      name: 'seeded-failure',
      description: 'Fails after a seeded choice',
      minimum: 0,
      seed: 5n,
      async run({ seed, trace }): Promise<never> {
        const order = shuffledIndexes(8, createSeededRandom(seed))
        trace.record('order', { first: order[0] ?? -1 })
        throw new Error(`failed with ${order.join(',')}`)
      },
    }
    const first = await executeWorkload(workload, { seed: 99n })
    const replay = await executeWorkload(workload, { seed: 99n })
    const other = await executeWorkload(workload, { seed: 100n })
    expect(first.ok).toBe(false)
    expect(replay.output).toBe(first.output)
    expect(other.output).not.toBe(first.output)
  })

  it('fails a workload that reports fewer operations than its minimum', async () => {
    const workload: Workload = {
      name: 'short',
      description: 'A short workload',
      minimum: 10,
      seed: 1n,
      run(): Promise<{ readonly operations: number }> {
        return Promise.resolve({ operations: 5 })
      },
    }
    const result = await executeWorkload(workload, { seed: 1n })
    expect(result.ok).toBe(false)
    expect(result.output).toContain('5 operations is below the minimum of 10')
  })

  it('fails a workload that never reaches quiescence with the same trace and replay', async () => {
    const workload: Workload = {
      name: 'stuck',
      description: 'Never settles',
      minimum: 0,
      seed: 1n,
      run({ trace }): Promise<never> {
        trace.record('waiting', { remaining: 1 })
        return new Promise<never>(() => {})
      },
    }
    const result = await executeWorkload(workload, { seed: 1n, timeoutMs: 10 })
    expect(result.ok).toBe(false)
    expect(result.output).toContain('FAIL stuck seed=1')
    expect(result.output).toContain('Workload did not reach quiescence within 10ms')
    expect(result.output).toContain('  #1 waiting remaining=1')
    expect(result.output).toContain('Replay: pnpm check:stress stuck --seed 1')
  })
})

describe('verification helpers', () => {
  it('collects tracked objects with GC and requires --expose-gc', () => {
    const retention = fileURLToPath(new URL('../src/retention.ts', import.meta.url))
    const success = `
      import { createRetentionProbe } from ${JSON.stringify(retention)}
      const probe = createRetentionProbe()
      probe.track({ waiter: 1 })
      const retained = await probe.countRetained()
      if (retained !== 0) process.exit(1)
      process.stdout.write('collected')
    `
    const collected = execFileSync(
      process.execPath,
      ['--expose-gc', '--input-type=module', '-e', success],
      { encoding: 'utf8' },
    )
    expect(collected).toBe('collected')

    const failure = `
      import { createRetentionProbe } from ${JSON.stringify(retention)}
      try {
        await createRetentionProbe().countRetained()
        process.exit(1)
      } catch (error) {
        process.stdout.write(error.message)
      }
    `
    const missing = execFileSync(process.execPath, ['--input-type=module', '-e', failure], {
      encoding: 'utf8',
      env: { ...process.env, NODE_OPTIONS: '' },
    })
    expect(missing).toContain('--expose-gc')
  })

  it('reports retention limits and restores a signal after quiescence', async () => {
    const trace = new FailureTrace()
    const read = (retained: number) => ({
      track(): void {},
      countRetained(): Promise<number> {
        return Promise.resolve(retained)
      },
    })
    await expect(verifyRetained({ probe: read(0), trace })).resolves.toBe(0)
    await expect(verifyRetained({ probe: read(RETAINED_LIMIT + 1), trace })).rejects.toThrow(
      `limit ${RETAINED_LIMIT}`,
    )
    const ready = new AsyncSignal()
    await verifySignalUsable({ ready, trace })
    expect(trace.entries().map(({ action }) => action)).toEqual([
      'retained',
      'retained',
      'progress-wait',
      'progress',
    ])
    ready.close()
  })
})

describe('heap growth check', () => {
  /** Takes 8 bytes for each item, so this is twice the limit. */
  const allocate = (): number[] => Array.from({ length: 128 * 1_024 }, (_, index) => index)

  /** Collects garbage as a workload does before each check. */
  const settleHeap = async (): Promise<void> => {
    await createRetentionProbe().countRetained()
  }

  it('passes when the growth is gone after another collection', async () => {
    const checkHeapGrowth = createHeapGrowthCheck()
    await settleHeap()
    await checkHeapGrowth()
    const memory = { spike: allocate() }
    const check = checkHeapGrowth()
    memory.spike = []
    await check
  })

  it('reports growth that remains', async () => {
    const checkHeapGrowth = createHeapGrowthCheck()
    await settleHeap()
    await checkHeapGrowth()
    const kept = allocate()
    await expect(checkHeapGrowth()).rejects.toThrow('The heap grew by more than 524288 bytes')
    expect(kept).toHaveLength(128 * 1_024)
  })

  it('reports growth that remains, though the first reading was unusually high', async () => {
    const checkHeapGrowth = createHeapGrowthCheck()
    const memory = { spike: [...allocate(), ...allocate()], kept: [0] }
    await checkHeapGrowth()
    memory.spike = []
    await settleHeap()
    await checkHeapGrowth()
    memory.kept = allocate()
    await expect(checkHeapGrowth()).rejects.toThrow('The heap grew by more than 524288 bytes')
    expect(memory.kept).toHaveLength(128 * 1_024)
  })
})

describe('stress command', () => {
  function capture(): {
    readonly write: (text: string) => void
    readonly writeError: (text: string) => void
    readonly saveFailure: (failure: SavedFailure) => string
    readonly output: () => string
    readonly saved: readonly SavedFailure[]
  } {
    const lines: string[] = []
    const saved: SavedFailure[] = []
    return {
      saved,
      saveFailure: (failure) => {
        saved.push(failure)
        return `failures/${failure.name}`
      },
      write: (text) => {
        lines.push(text)
      },
      writeError: (text) => {
        lines.push(text)
      },
      output: () => lines.join('\n'),
    }
  }

  const passing: Workload = {
    name: 'passing',
    description: 'Passes',
    minimum: 1,
    seed: 3n,
    run(): Promise<{ readonly operations: number; readonly retained: number }> {
      return Promise.resolve({ operations: 1, retained: 0 })
    },
  }

  it('runs a selected workload with its default seed', async () => {
    const terminal = capture()
    const code = await runCli(['passing'], { environment: terminal, registry: [passing] })
    expect(code).toBe(0)
    expect(terminal.output()).toContain('PASS passing seed=3 operations=1 retained=0')
  })

  it('saves the whole report of a failure and says where', async () => {
    const terminal = capture()
    const failing: Workload = {
      name: 'failing',
      description: 'Fails',
      minimum: 1,
      seed: 3n,
      run(): Promise<never> {
        return Promise.reject(new Error('lost a unit'))
      },
    }
    const registry = [passing, failing]
    expect(await runCli(['--seed', '9'], { environment: terminal, registry })).toBe(1)
    expect(terminal.saved).toHaveLength(1)
    expect(terminal.saved[0]).toMatchObject({ name: 'failing', seed: 9n })
    expect(terminal.saved[0]?.report).toContain('lost a unit')
    expect(terminal.saved[0]?.report).toContain('pnpm check:stress failing --seed 9')
    expect(terminal.output()).toContain('Saved to failures/failing')
  })

  it('rejects unknown workload names and unknown options', async () => {
    const terminal = capture()
    expect(await runCli(['missing'], { environment: terminal, registry: [passing] })).toBe(1)
    expect(terminal.output()).toContain('Unknown workload missing')
    const optionTerminal = capture()
    expect(await runCli(['--bogus'], { environment: optionTerminal, registry: [passing] })).toBe(1)
    expect(optionTerminal.output()).toContain("Unknown option '--bogus'")
  })
})
