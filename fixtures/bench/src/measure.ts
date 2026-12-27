// Measures one library in one scenario and prints its nanoseconds per operation, or its bytes with --heap.
import { deepStrictEqual } from 'node:assert/strict'
import { memoryUsage } from 'node:process'
import { parseArgs } from 'node:util'
import { measure } from 'mitata'
import { scenarios, takeWorkCalls } from './scenarios.ts'

const { values } = parseArgs({
  options: {
    scenario: { type: 'string', default: '' },
    library: { type: 'string', default: '' },
    heap: { type: 'boolean', default: false },
  },
})
const scenario = scenarios[values.scenario]
const library = scenario?.libraries[values.library]
if (!scenario || !library) throw new Error(`Unknown case: ${values.scenario} ${values.library}`)
// Functions do not keep the narrowing above.
const operation = library
const { calls, concurrency, expected } = scenario

function runTogether(): Promise<unknown> {
  return Promise.all(Array.from({ length: concurrency }, () => operation()))
}

const first = operation()
// mitata would time anything else as synchronous work.
if (!(first instanceof Promise)) throw new Error('Expected a native promise')
deepStrictEqual({ result: await first, calls: takeWorkCalls() }, { result: expected, calls })

const stats = await measure(concurrency === 1 ? operation : runTogether, {
  min_cpu_time: 300e6,
  // A small batch stays well within the young generation, where nothing is collected mid-sample.
  ...(values.heap && { heap: (): number => memoryUsage().heapUsed, batch_samples: 64 }),
})

// Use the mean, because a median hides the garbage collection that allocations cause.
const cost = values.heap ? stats.heap?.avg : stats.avg
if (cost === undefined) throw new Error('Expected a heap measurement')
console.log(cost / concurrency)
// Opossum keeps a timer for its statistics.
process.exit()
