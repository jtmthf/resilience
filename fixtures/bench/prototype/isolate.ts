// Run only the synchronous decisions. Keep each implementation in its own
// process so the other driver's object shapes don't influence optimization.
import { execFileSync } from 'node:child_process'
import { strict as assert } from 'node:assert'
import { measure, do_not_optimize } from 'mitata'
import { driver, nested, single, type Reply } from './kernel.ts'
const [, , variant, scenario] = process.argv
if (variant === 'A' || variant === 'B') {
  const options = { plan: scenario === 'single' ? single : nested, now: () => 0 }
  const ok: Reply<number, string> = { ok: true, value: 42 }
  const failed: Reply<number, string> = { ok: false, error: 'offline' }
  const attempts = scenario === 'retry' ? 3 : 1
  function run() {
    const state = driver<number, string>(variant === 'A' ? 'A' : 'B', options)
    let step = state.next()
    let calls = 0
    while (!step.done) {
      if (step.value.kind !== 'invoke') throw Error('unexpected delay')
      step = state.next(++calls === attempts ? ok : failed)
    }
    if (!step.value.ok) throw Error('unexpected failure')
    do_not_optimize(step.value.value)
    return step.value.value + calls
  }
  assert.equal(run(), 42 + attempts)
  const timing = await measure(run, { min_cpu_time: 300e6 })
  const heap = await measure(run, {
    min_cpu_time: 150e6,
    heap: () => process.memoryUsage().heapUsed,
    batch_samples: 64,
  })
  if (!heap.heap) throw Error('heap')
  console.log(JSON.stringify([variant, scenario, timing.avg, heap.heap.avg]))
} else {
  for (const workload of ['single', 'pipeline', 'retry']) {
    for (let i = 0; i < 3; i++) {
      for (const candidate of i === 1 ? ['B', 'A'] : ['A', 'B']) {
        process.stdout.write(
          execFileSync(process.execPath, [
            '--min-semi-space-size=256',
            '--max-semi-space-size=256',
            'isolate.ts',
            candidate,
            workload,
          ]),
        )
      }
    }
  }
}
