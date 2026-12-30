import { memoryUsage } from 'node:process'

/** Failed stress runs fail far above this bound; a few stack references can survive a collection. */
export const RETAINED_LIMIT = 32

/** Far below the 8 bytes that even a bare reference to each of 900,000 forgotten items would take. */
const HEAP_GROWTH_LIMIT = 512 * 1_024

export interface RetentionProbe {
  track(value: object): void
  countRetained(): Promise<number>
}

function collectGarbage(): void {
  if (typeof gc !== 'function') {
    throw new Error('Run the stress command with Node.js --expose-gc')
  }
  gc()
}

function nextTurn(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve)
  })
}

export function createRetentionProbe(): RetentionProbe {
  const references: WeakRef<object>[] = []
  return {
    track(value: object): void {
      references.push(new WeakRef(value))
    },
    async countRetained(): Promise<number> {
      await nextTurn()
      for (let pass = 0; pass < 3; pass += 1) collectGarbage()
      return references.filter((reference) => reference.deref() !== undefined).length
    },
  }
}

/**
 * Catches records that hold none of the tracked objects. Call the check after each segment of a
 * run, once a probe has collected garbage. It compares the heap with that of the first segment,
 * which also pays for compiling the code.
 */
export function createHeapGrowthCheck(): () => void {
  let baseline: number | undefined
  return () => {
    const { heapUsed } = memoryUsage()
    baseline ??= heapUsed
    if (heapUsed - baseline > HEAP_GROWTH_LIMIT) {
      throw new Error(`The heap grew by more than ${HEAP_GROWTH_LIMIT} bytes`)
    }
  }
}
