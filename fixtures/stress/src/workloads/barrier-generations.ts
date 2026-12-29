import { createSeededRandom } from '@resiliencejs/schedule/testing'
import { Barrier, BrokenBarrierError } from '@resiliencejs/sync'
import { describeValue } from '../describe.ts'
import type { Workload, WorkloadReport } from '../harness.ts'
import { createScopeSource, createSignalSource } from '../interruption.ts'
import { createRetentionProbe } from '../retention.ts'
import { nextTurn } from '../semaphore.ts'
import { verifyRetained } from '../verify.ts'

const PARTICIPANTS = 4
/** A tenth of the rounds shows a leak without spending the run on weak references. */
const TRACKING_INTERVAL = 10

export interface BarrierWorkloadOptions {
  /** How many rounds to end. */
  readonly size: number
  /** Replaces the barrier, so that a test can break it. */
  readonly create?: (participants: number) => Barrier
}

function chooseEnding(sample: number): 'complete' | 'interrupt' | 'reset' {
  if (sample < 0.7) return 'complete'
  return sample < 0.9 ? 'interrupt' : 'reset'
}

function describeOutcome(reason: unknown): string {
  if (!(reason instanceof BrokenBarrierError)) return describeValue(reason)
  return `broken by ${reason.cause === undefined ? 'reset' : describeValue(reason.cause)}`
}

export function barrierGenerations({
  size,
  create = (participants): Barrier => new Barrier(participants),
}: BarrierWorkloadOptions): Workload {
  return {
    name: 'barrier-generations',
    description: 'Complete, interrupt and reset the rounds of one barrier',
    minimum: size,
    seed: 169n,
    async run({ seed, trace }): Promise<WorkloadReport> {
      const barrier = create(PARTICIPANTS)
      const random = createSeededRandom(seed)
      const probe = createRetentionProbe()
      const counts = { complete: 0, interrupt: 0, reset: 0 }

      for (let round = 0; round < size; round++) {
        const ending = chooseEnding(random.next())
        const victim = Math.floor(random.next() * (PARTICIPANTS - 1))
        trace.record('round', { round, ending, victim })
        const sources = Array.from({ length: PARTICIPANTS }, () =>
          random.next() < 0.5 ? createSignalSource() : createScopeSource(),
        )
        // The last participant stays away from a round that must break.
        const present = ending === 'complete' ? sources : sources.slice(0, -1)
        const outcomes = present.map(({ waitOptions }) => {
          const arrival = barrier.arriveAndWait(waitOptions)
          if (round % TRACKING_INTERVAL === 0) probe.track(arrival)
          return arrival.then(() => 'released', describeOutcome)
        })
        if (ending === 'interrupt') sources[victim]?.interrupt(round)
        if (ending === 'reset') barrier.reset()
        if (barrier.broken !== (ending === 'interrupt')) {
          throw new Error(`Expected broken=${ending === 'interrupt'} after ${ending}`)
        }
        // Whoever is left has been released or rejected, so this must leave the next round alone.
        for (const source of sources) source.interrupt(-1)
        if (barrier.broken !== (ending === 'interrupt')) {
          throw new Error(`A late interruption changed the round after ${ending}`)
        }
        const expected = {
          complete: 'released',
          interrupt: `broken by ${round}`,
          reset: 'broken by reset',
        }[ending]
        for (const [participant, outcome] of (await Promise.all(outcomes)).entries()) {
          const wanted = ending === 'interrupt' && participant === victim ? String(round) : expected
          if (outcome !== wanted) {
            throw new Error(`Expected participant ${participant} ${wanted}, received ${outcome}`)
          }
        }
        if (ending === 'interrupt') barrier.reset()
        counts[ending]++
        for (const source of sources) source.dispose()
        if (round % 1_024 === 0) await nextTurn()
      }

      trace.record('quiescent', counts)
      if (Object.values(counts).includes(0)) throw new Error('A way to end a round never occurred')
      const retained = await verifyRetained({ probe, trace })
      await Promise.all(Array.from({ length: PARTICIPANTS }, () => barrier.arriveAndWait()))
      return { operations: size, retained }
    },
  }
}
