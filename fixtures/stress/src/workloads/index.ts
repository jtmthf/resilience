import type { Workload } from '../harness.ts'
import { cancellationStorm } from './cancellation-storm.ts'
import { signalWaiters } from './signal-waiters.ts'

export const workloads: readonly Workload[] = [signalWaiters, cancellationStorm]
