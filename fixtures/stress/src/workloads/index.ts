import type { Workload } from '../harness.ts'
import { barrierGenerations } from './barrier-generations.ts'
import { cancellationStorm } from './cancellation-storm.ts'
import { flightCallers } from './flight-callers.ts'
import { flightSequence } from './flight-sequence.ts'
import { flightTransitions } from './flight-transitions.ts'
import { keyedSequence } from './keyed-sequence.ts'
import { keyedTransitions } from './keyed-transitions.ts'
import { latchWaiters } from './latch-waiters.ts'
import { mutexContention } from './mutex-contention.ts'
import { poolLifecycle } from './pool-lifecycle.ts'
import { queueBackpressure } from './queue-backpressure.ts'
import { queueScheduling } from './queue-scheduling.ts'
import { queueStorm } from './queue-storm.ts'
import { readWriteContention } from './read-write-contention.ts'
import { semaphoreCycles } from './semaphore-cycles.ts'
import { semaphoreStorm } from './semaphore-storm.ts'
import { semaphoreTransitions } from './semaphore-transitions.ts'
import { semaphoreWaiters } from './semaphore-waiters.ts'
import { signalWaiters } from './signal-waiters.ts'
import { taskGroupChildren } from './task-group-children.ts'
import { taskGroupTrees } from './task-group-trees.ts'

export const workloads: readonly Workload[] = [
  signalWaiters,
  cancellationStorm,
  semaphoreCycles({ size: 1_000_000 }),
  semaphoreTransitions({ size: 1_000_000 }),
  semaphoreWaiters({ size: 100_000 }),
  semaphoreStorm({ size: 100_000 }),
  mutexContention({ size: 100_000 }),
  readWriteContention({ size: 100_000 }),
  barrierGenerations({ size: 100_000 }),
  latchWaiters({ size: 100_000 }),
  taskGroupChildren({ size: 1_000_000 }),
  taskGroupTrees({ size: 100_000 }),
  poolLifecycle({ rounds: 10_000 }),
  keyedSequence({ size: 1_000_000 }),
  keyedTransitions({ size: 100_000 }),
  flightSequence({ size: 1_000_000 }),
  flightCallers({ size: 10_000 }),
  flightTransitions({ size: 100_000 }),
  queueStorm({ size: 100_000 }),
  queueScheduling({ size: 100_000 }),
  queueBackpressure({ size: 100_000 }),
]
