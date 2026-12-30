import {
  TaskGroup,
  type TaskContext,
  type TaskGroupOptions,
  type TrackableHandle,
} from '@resiliencejs/sync'
import { expect, it } from 'vitest'
import { executeWorkload } from '../src/harness.ts'
import { taskGroupChildren } from '../src/workloads/task-group-children.ts'
import { taskGroupTrees } from '../src/workloads/task-group-trees.ts'
import { expectReplayedFailure } from './expect-replayed-failure.ts'
import './expose-gc.ts'

/** Keeps the promise of every child it ever spawned. */
class HoardingGroup extends TaskGroup {
  readonly #children: Promise<unknown>[] = []

  override spawn<T>(work: (context: TaskContext) => T): Promise<Awaited<T>> {
    const child = super.spawn(work)
    this.#children.push(child)
    return child
  }
}

/** Keeps the handle of every child it ever tracked, but not its promise. */
class HandleHoardingGroup extends TaskGroup {
  readonly #handles: TrackableHandle<unknown>[] = []

  override track<T>(begin: (context: TaskContext) => TrackableHandle<T>): Promise<T> {
    return super.track((context) => {
      const handle = begin(context)
      this.#handles.push(handle)
      return handle
    })
  }
}

/**
 * Keeps a record of every child, which holds none of the child's own objects. Each one is large
 * enough to pass the heap limit within a segment, so garbage collection cannot shift the report.
 */
class RecordingGroup extends TaskGroup {
  readonly #records: (readonly number[])[] = []

  override spawn<T>(work: (context: TaskContext) => T): Promise<Awaited<T>> {
    this.#records.push(Array.from({ length: 64 }, () => this.#records.length))
    return super.spawn(work)
  }
}

/** Loses the failure of every spawned child. */
class ForgetfulGroup extends TaskGroup {
  override spawn<T>(work: (context: TaskContext) => T): Promise<Awaited<T>> {
    const { promise, resolve } = Promise.withResolvers<Awaited<T>>()
    void super.spawn(async (context) => {
      try {
        resolve(await work(context))
      } catch (error) {
        resolve(Promise.reject(error))
      }
    })
    return promise
  }
}

it('passes when a group forgets the children that succeeded', async () => {
  const workload = taskGroupChildren({ size: 50_000 })
  const result = await executeWorkload(workload, { seed: 0n })
  expect(result.output).toMatch(/^PASS task-group-children seed=0 operations=50000 retained=\d+$/)
})

it.each([
  { defect: 'retains its children', Defective: HoardingGroup, message: /Retained \d+ tracked/ },
  { defect: 'retains handles', Defective: HandleHoardingGroup, message: /Retained \d+ tracked/ },
  {
    defect: 'keeps a record of each child',
    Defective: RecordingGroup,
    message: /The heap grew by more than \d+ bytes/,
  },
  { defect: 'loses failures', Defective: ForgetfulGroup, message: /Expected \d+ kept failures/ },
])('reports a group that $defect, and replays it', async ({ Defective, message }) => {
  const workload = taskGroupChildren({
    size: 50_000,
    create: (options) => new Defective(options),
  })
  await expectReplayedFailure(workload, message)
})

/** Closes when cancelled, but never tells its children. */
class SilentGroup extends TaskGroup {
  override cancel(): void {
    this.join().catch(() => {})
  }
}

/** Abandons its children once it is cancelled. */
class HastyGroup extends TaskGroup {
  #abandoned: { readonly reason: unknown } | undefined

  override cancel(reason?: unknown): void {
    this.#abandoned ??= { reason }
    super.cancel(reason)
  }

  override async join(): Promise<void> {
    if (this.#abandoned !== undefined) throw this.#abandoned.reason
    await super.join()
  }
}

/** Lets siblings continue after a failure in either mode. */
class TolerantGroup extends TaskGroup {
  constructor(options: TaskGroupOptions) {
    super({ ...options, failureMode: 'collect' })
  }
}

/** Forgets a tracked child as soon as its outcome settles. */
class ImpatientGroup extends TaskGroup {
  override track<T>(begin: (context: TaskContext) => TrackableHandle<T>): Promise<T> {
    return super.track((context) => {
      const handle = begin(context)
      return {
        cancel: (reason) => handle.cancel(reason),
        outcome: handle.outcome,
        quiescence: Promise.resolve(),
      }
    })
  }
}

// Under CPU contention the retention replay can take over 8 s across both runs.
const nestedGroupOptions = { timeout: 30_000 }

it(
  'passes when nested groups fail, are cancelled and settle late as the rules say',
  nestedGroupOptions,
  async () => {
    const result = await executeWorkload(taskGroupTrees({ size: 5_000 }), { seed: 174n })
    expect(result.output).toMatch(/^PASS task-group-trees seed=174 operations=\d+ retained=\d+$/)
  },
)

it.each([
  {
    defect: 'leaves its children running when cancelled',
    Defective: SilentGroup,
    message: /Expected child \d+ to end with \d+, but it is pending/,
  },
  {
    defect: 'abandons cancelled children',
    Defective: HastyGroup,
    message: /Expected group \d+ to be pending, but it ended with \d+/,
  },
  {
    defect: 'ignores a sibling failure',
    Defective: TolerantGroup,
    message: /Closed group \d+ accepted a child/,
  },
  {
    defect: 'ignores quiescence',
    Defective: ImpatientGroup,
    message: /Expected group \d+ to be pending, but it ended with/,
  },
  { defect: 'retains its children', Defective: HoardingGroup, message: /Retained \d+ tracked/ },
])(
  'reports nested groups when one $defect, and replays it',
  nestedGroupOptions,
  async ({ Defective, message }) => {
    const workload = taskGroupTrees({ size: 5_000, create: (options) => new Defective(options) })
    await expectReplayedFailure(workload, message)
  },
)
