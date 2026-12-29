import { memoryUsage } from 'node:process'
import { TaskGroup, type TaskGroupOptions, type TrackableHandle } from '@resiliencejs/sync'
import type { Workload, WorkloadReport } from '../harness.ts'
import { createRetentionProbe, type RetentionProbe } from '../retention.ts'
import { nextTurn } from '../semaphore.ts'
import { verifyRetained } from '../verify.ts'

/** Children that stay live while the others come and go. */
const OUTSTANDING = 64
/** Retention is checked after each segment, and each ends with a failure that the group must keep. */
const SEGMENTS = 10
/** Shows a leak without spending the run on weak references. Odd, to reach both kinds of children. */
const TRACKING_INTERVAL = 11
/** Far below the 8 bytes that even a bare reference to each of 900,000 children would take. */
const HEAP_GROWTH_LIMIT = 512 * 1_024

export interface TaskGroupWorkloadOptions {
  /** How many children to start. */
  readonly size: number
  /** Replaces the group, so that a test can break it. */
  readonly create?: (options: TaskGroupOptions) => TaskGroup
}

function handleOf<T>(value: Promise<T>): TrackableHandle<T> {
  return {
    cancel(): void {},
    outcome: value.then((settled) => ({ kind: 'success', value: settled })),
    quiescence: value,
  }
}

interface ChildOptions {
  readonly group: TaskGroup
  readonly id: number
  readonly probe: RetentionProbe
}

/** Runs one successful child to its end. Half are spawned and half are tracked. */
async function runChild({
  group,
  id,
  probe,
}: Omit<ChildOptions, 'probe'> & Partial<Pick<ChildOptions, 'probe'>>): Promise<void> {
  const value = { id }
  let child: Promise<{ readonly id: number }>
  if (id % 2 === 0) child = group.spawn(() => value)
  else {
    const handle = handleOf(Promise.resolve(value))
    probe?.track(handle)
    child = group.track(() => handle)
  }
  probe?.track(child)
  probe?.track(value)
  const received = await child
  if (received !== value) throw new Error(`Child ${id} delivered the value of ${received.id}`)
}

/** Fails one child, keeping its reason only weakly. */
async function failChild({ group, id, probe }: ChildOptions): Promise<void> {
  const reason = new Error(`failure ${id}`)
  probe.track(reason)
  await group
    .spawn(() => {
      throw reason
    })
    .catch(() => {})
}

/** Starts a child that ends when the returned function is called. */
function startOutstanding({ group, id, probe }: ChildOptions): () => void {
  const { promise, resolve } = Promise.withResolvers<void>()
  probe.track(id % 2 === 0 ? group.spawn(() => promise) : group.track(() => handleOf(promise)))
  return resolve
}

function verifyFailures(reason: unknown, expected: readonly string[]): void {
  const errors: readonly unknown[] = reason instanceof AggregateError ? reason.errors : [reason]
  const messages = errors.map((error) => (error instanceof Error ? error.message : String(error)))
  if (messages.join() !== expected.join()) {
    throw new Error(`Expected ${expected.join()} from the join, received ${messages.join()}`)
  }
}

export function taskGroupChildren({
  size,
  create = (options): TaskGroup => new TaskGroup(options),
}: TaskGroupWorkloadOptions): Workload {
  return {
    name: 'task-group-children',
    description: 'Run successful children in sequence beside outstanding and failed ones',
    minimum: size,
    seed: 0n,
    async run({ trace }): Promise<WorkloadReport> {
      const group = create({ failureMode: 'collect' })
      const outstanding = createRetentionProbe()
      const releases = Array.from({ length: OUTSTANDING }, (_, id) =>
        startOutstanding({ group, id, probe: outstanding }),
      )
      const failures = createRetentionProbe()
      const expectedFailures: string[] = []
      const segmentSize = Math.ceil(size / SEGMENTS)
      let children = 0
      let baseline: number | undefined
      let retained = 0

      for (let segment = 1; segment <= SEGMENTS; segment++) {
        // A new probe each time keeps its references out of the heap growth.
        const probe = createRetentionProbe()
        for (const end = segment * segmentSize; children < end; children++) {
          trace.record('child', { id: children })
          const isTracked = children % TRACKING_INTERVAL === 0
          await runChild({ group, id: children, ...(isTracked && { probe }) })
          if (children % 4_096 === 0) await nextTurn()
        }
        trace.record('failure', { segment })
        await failChild({ group, id: segment, probe: failures })
        expectedFailures.push(`failure ${segment}`)

        retained = Math.max(retained, await verifyRetained({ probe, trace }))
        const kept = await failures.countRetained()
        if (kept !== segment) throw new Error(`Expected ${segment} kept failures, received ${kept}`)
        const { heapUsed } = memoryUsage()
        // The first segment also pays for compiling the code.
        baseline ??= heapUsed
        if (heapUsed - baseline > HEAP_GROWTH_LIMIT) {
          throw new Error(`The heap grew by more than ${HEAP_GROWTH_LIMIT} bytes`)
        }
      }

      const progress = { joined: false }
      const join = group.join().then(
        () => {
          throw new Error('The join lost every failure')
        },
        (reason: unknown) => {
          progress.joined = true
          return reason
        },
      )
      const releaseLast = releases.pop()
      for (const release of releases.splice(0)) release()
      // One child is still live, so the group must have let go of the others by itself.
      retained = Math.max(retained, await verifyRetained({ probe: outstanding, trace }))
      if (progress.joined) throw new Error('The join ended before the last child')
      releaseLast?.()
      verifyFailures(await join, expectedFailures)
      trace.record('quiescent', { children, failures: expectedFailures.length })
      return { operations: children, retained }
    },
  }
}
