const rounds = 25
const concurrentTasks = 64

interface StressHarnessOptions {
  readonly label: string
  readonly operation: (tokens: readonly string[]) => string
  readonly expectedFor: (round: number, index: number) => string
}

async function yieldMicrotasks(count: number): Promise<void> {
  for (let step = 0; step < count; step += 1) {
    await Promise.resolve()
  }
}

function logRunMarker(label: string): void {
  const runtimeConsole = (
    globalThis as { console?: { log: (...args: readonly unknown[]) => void } }
  ).console
  const marker = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  runtimeConsole?.log(`${label} stress run marker: ${marker}`)
}

export async function runStressHarness({
  label,
  operation,
  expectedFor,
}: StressHarnessOptions): Promise<void> {
  let completed = 0

  for (let round = 0; round < rounds; round += 1) {
    const tasks = Array.from({ length: concurrentTasks }, (_, index) => {
      const tokens = [` round ${round} `, `TASK ${index}`]
      const expected = expectedFor(round, index)

      return (async () => {
        await yieldMicrotasks((round + index) % 4)
        const result = operation(tokens)
        completed += 1
        return { index, expected, result }
      })()
    })

    const results = await Promise.all(tasks)
    if (results.length !== concurrentTasks) {
      throw new Error(`Expected ${concurrentTasks} results, received ${results.length}`)
    }
    for (let index = 0; index < results.length; index += 1) {
      const result = results[index]
      if (!result || result.index !== index) {
        throw new Error(`Expected result for task ${index} at position ${index}`)
      }
      if (result.result !== result.expected) {
        throw new Error(
          `Task ${index} in round ${round} returned ${JSON.stringify(result.result)} instead of ${JSON.stringify(result.expected)}`,
        )
      }
    }
  }

  if (completed !== rounds * concurrentTasks) {
    throw new Error(`Expected ${rounds * concurrentTasks} completed tasks, received ${completed}`)
  }

  logRunMarker(label)
}
