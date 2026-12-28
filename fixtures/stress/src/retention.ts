/** Failed stress runs fail far above this bound; a few stack references can survive a collection. */
export const RETAINED_LIMIT = 32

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
