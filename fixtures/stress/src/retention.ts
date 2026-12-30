import { memoryUsage } from 'node:process'

/** Failed stress runs fail far above this bound; a few stack references can survive a collection. */
export const RETAINED_LIMIT = 32

/** Far below the 8 bytes that even a bare reference to each of 900,000 forgotten items would take. */
const HEAP_GROWTH_LIMIT = 512 * 1_024

/** Collections that growth must survive to count. The spikes seen under load were gone after one. */
const GROWTH_PASSES = 5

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
 * run, once a probe has collected garbage. It compares the heap with its lowest size after an
 * earlier segment. Compiling the code happens mostly in the first segment, before any comparison.
 *
 * The heap includes whatever else the process allocates, so one reading can be far too high. Growth
 * counts only if it survives further collections.
 */
export function createHeapGrowthCheck(): () => Promise<void> {
  let lowest = Number.POSITIVE_INFINITY
  const hasGrown = (): boolean => {
    const { heapUsed } = memoryUsage()
    lowest = Math.min(lowest, heapUsed)
    return heapUsed - lowest > HEAP_GROWTH_LIMIT
  }
  return async () => {
    for (let pass = 0; hasGrown(); pass += 1) {
      if (pass === GROWTH_PASSES) {
        throw new Error(`The heap grew by more than ${HEAP_GROWTH_LIMIT} bytes`)
      }
      await nextTurn()
      collectGarbage()
    }
  }
}
