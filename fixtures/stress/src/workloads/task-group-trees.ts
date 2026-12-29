import type { RandomSource } from '@resiliencejs/schedule'
import { createSeededRandom } from '@resiliencejs/schedule/testing'
import {
  ClosedError,
  type TaskGroup,
  type TaskGroupOptions,
  type TrackableHandle,
} from '@resiliencejs/sync'
import { describeValue } from '../describe.ts'
import type { Workload, WorkloadReport } from '../harness.ts'
import { createRandomSource, type InterruptionSource } from '../interruption.ts'
import { createRetentionProbe, type RetentionProbe } from '../retention.ts'
import { nextTurn, randomInteger } from '../semaphore.ts'
import {
  combined,
  ModelGroup,
  SUCCESS,
  type ModelChild,
  type Outcome,
} from '../task-group-model.ts'
import { createTaskGroup, type TaskGroupWorkloadOptions } from '../task-group.ts'
import type { FailureTrace } from '../trace.ts'
import { verifyRetained } from '../verify.ts'

/** Random actions on one tree before it is drained. */
const ACTIONS_PER_TREE = 40
const MAX_DEPTH = 3

interface Child {
  readonly model: ModelChild
  readonly settle: (outcome: Outcome) => void
  /** Ends the work that outlives the outcome of a tracked child. */
  readonly finish: () => void
}

interface StartedChild extends Omit<Child, 'model'> {
  readonly ended: Promise<void>
}

type HandleOutcome = Awaited<TrackableHandle<void>['outcome']>

interface Group {
  readonly model: ModelGroup
  readonly depth: number
  readonly group: TaskGroup
  readonly join: () => void
}

function outcomeOf(reason: unknown): Outcome {
  if (reason instanceof AggregateError) return combined(reason.errors.map(outcomeOf))
  // Failures carry their identifier as the message.
  return reason instanceof Error ? reason.message : describeValue(reason)
}

/** Cancellations of each kind count only if a child was live to notice. */
function createCounts(): Record<
  'cancellations' | 'interruptions' | 'siblingFailures' | 'lateSettlements' | 'nested' | 'refusals',
  number
> {
  return {
    cancellations: 0,
    interruptions: 0,
    siblingFailures: 0,
    lateSettlements: 0,
    nested: 0,
    refusals: 0,
  }
}

/** What every tree of a run shares. */
interface Run {
  readonly create: (options: TaskGroupOptions) => TaskGroup
  readonly random: RandomSource
  readonly trace: FailureTrace
  readonly probe: RetentionProbe
  readonly counts: ReturnType<typeof createCounts>
  /** Finished groups stay reachable, so that a child they keep counts as retained. */
  readonly finished: TaskGroup[]
  children: number
}

/** Acts at random on one root group and those nested in it, and compares each step with the model. */
class Tree {
  readonly #run: Run
  readonly #source: InterruptionSource
  readonly #groups: [Group, ...Group[]]
  readonly #children: Child[] = []
  readonly #outcomes = new Map<ModelChild | ModelGroup, Outcome>()
  #lastId = 0

  constructor(run: Run) {
    this.#run = run
    this.#source = createRandomSource(run.random)
    const model = new ModelGroup({ id: this.#nextId(), cancelsSiblings: this.#chance(0.5) })
    run.trace.record('root', {
      group: model.id,
      cancelsSiblings: model.cancelsSiblings,
      source: this.#source.kind,
    })
    const group = this.#createGroup(model, this.#source.waitOptions)
    const join = (): void => this.#observe(model, group.join())
    this.#groups = [{ model, depth: 1, group, join }]
  }

  async run(): Promise<void> {
    const [{ model: root }] = this.#groups
    for (let action = 0; action < ACTIONS_PER_TREE && !root.closed; action++) {
      this.#act()
      await this.#check()
    }
    if (root.closed) this.#verifyRefusal(this.#groups[0])
    await this.#drain()
    this.#source.dispose()
    for (const { group } of this.#groups) this.#run.finished.push(group)
  }

  #act(): void {
    const sample = this.#run.random.next()
    const target = this.#pick(this.#groups) ?? this.#groups[0]
    if (sample < 0.5) this.#spawn(target)
    else if (sample < 0.62) this.#nest(target)
    else if (sample < 0.92) this.#releaseAny()
    else if (sample < 0.95) this.#cancel(target)
    else if (sample < 0.96) this.#interrupt()
    else this.#join(target)
  }

  /** Joins every group, then releases the children that cancellation did not end. */
  async #drain(): Promise<void> {
    for (const group of this.#groups) {
      this.#join(group)
      // Otherwise the next join could overtake a failure on its way through the parents.
      await this.#check()
    }
    while (this.#releaseAny()) await this.#check()
    const unfinished = this.#groups.find(({ model }) => model.outcome === undefined)
    if (unfinished) throw new Error(`Group ${unfinished.model.id} never finished`)
  }

  #nextId(): number {
    return ++this.#lastId
  }

  #chance(probability: number): boolean {
    return this.#run.random.next() < probability
  }

  #pick<T>(items: readonly T[]): T | undefined {
    return items[randomInteger(this.#run.random, { min: 0, max: items.length - 1 })]
  }

  #createGroup(model: ModelGroup, interruption: TaskGroupOptions): TaskGroup {
    const failureMode = model.cancelsSiblings ? 'cancel' : 'collect'
    return this.#run.create({ ...interruption, failureMode })
  }

  #observe(model: ModelChild | ModelGroup, ended: Promise<unknown>): void {
    ended.then(
      () => this.#outcomes.set(model, SUCCESS),
      (reason: unknown) => this.#outcomes.set(model, outcomeOf(reason)),
    )
  }

  /** Checks that a closed group refuses a child without calling its work. */
  #verifyRefusal({ model, group }: Group): void {
    this.#run.trace.record('refuse', { group: model.id })
    const work = { called: false }
    try {
      group
        .spawn(() => {
          work.called = true
        })
        .catch(() => {})
    } catch (error) {
      if (!(error instanceof ClosedError)) throw error
      if (work.called) throw new Error(`Closed group ${model.id} called the work`)
      this.#run.counts.refusals++
      return
    }
    throw new Error(`Closed group ${model.id} accepted a child`)
  }

  #spawn(target: Group): void {
    if (target.model.closed) {
      this.#verifyRefusal(target)
      return
    }
    const id = this.#nextId()
    const [cooperative, tracked] = [this.#chance(0.5), this.#chance(0.4)]
    this.#run.trace.record('spawn', { group: target.model.id, child: id, cooperative, tracked })
    const model = target.model.add({ id, cooperative, tracked })
    const { ended, ...controls } = tracked
      ? this.#startTracked(target.group, cooperative)
      : this.#startSpawned(target.group, cooperative)
    this.#run.children++
    this.#run.probe.track(ended)
    this.#observe(model, ended)
    const child: Child = { model, ...controls }
    this.#children.push(child)
    // Some children end before the caller can do anything else.
    if (this.#chance(0.2)) this.#release(child)
  }

  #startSpawned(group: TaskGroup, cooperative: boolean): StartedChild {
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    let stopListening = (): void => {}
    const ended = group.spawn((context) => {
      if (cooperative) {
        const { signal } = context
        const stop = (): void => reject(signal.reason)
        signal.addEventListener('abort', stop, { once: true })
        // The listener would keep the child reachable through the group's signal.
        stopListening = (): void => signal.removeEventListener('abort', stop)
      }
      return promise
    })
    return {
      ended,
      settle: (outcome): void => {
        stopListening()
        if (outcome === SUCCESS) resolve()
        else reject(new Error(outcome))
      },
      finish: (): void => {},
    }
  }

  #startTracked(group: TaskGroup, cooperative: boolean): StartedChild {
    const outcome = Promise.withResolvers<HandleOutcome>()
    const quiescence = Promise.withResolvers<void>()
    const ended = group.track(() => ({
      cancel: (reason): void => {
        if (cooperative) outcome.resolve({ kind: 'cancelled', error: reason })
      },
      outcome: outcome.promise,
      quiescence: quiescence.promise,
    }))
    return {
      ended,
      settle: (text): void => {
        if (text === SUCCESS) outcome.resolve({ kind: 'success', value: undefined })
        else outcome.resolve({ kind: 'failure', error: new Error(text) })
      },
      finish: quiescence.resolve,
    }
  }

  #nest(target: Group): void {
    if (target.depth === MAX_DEPTH) return
    if (target.model.closed) {
      this.#verifyRefusal(target)
      return
    }
    const { model: parent, depth } = target
    const model = new ModelGroup({
      id: this.#nextId(),
      parent,
      cancelsSiblings: this.#chance(0.5),
    })
    this.#run.trace.record('nest', {
      group: parent.id,
      nested: model.id,
      cancelsSiblings: model.cancelsSiblings,
    })
    const joined = Promise.withResolvers<void>()
    const ended = target.group.spawn(({ signal }) => {
      const group = this.#createGroup(model, { signal })
      const join = (): void => joined.resolve(group.join())
      this.#groups.push({ model, depth: depth + 1, group, join })
      return joined.promise
    })
    this.#run.children++
    this.#run.counts.nested++
    this.#run.probe.track(ended)
    this.#observe(model, ended)
  }

  /** Returns whether a child was left to release. */
  #releaseAny(): boolean {
    const child = this.#pick(this.#children.filter(({ model }) => model.parent.isLive(model)))
    if (child === undefined) return false
    this.#release(child)
    return true
  }

  #release({ model, settle, finish }: Child): void {
    const { id, parent } = model
    const { counts, trace } = this.#run
    const wasCancelled = parent.cancellation !== undefined
    if (wasCancelled) counts.lateSettlements++
    if (model.outcome !== undefined) {
      trace.record('finish', { child: id })
      parent.finish(model)
      finish()
      return
    }
    const outcome = this.#chance(0.8) ? SUCCESS : String(this.#nextId())
    trace.record('settle', { child: id, outcome })
    const hasSiblings = parent.liveCount > 1
    parent.settle(model, outcome)
    if (hasSiblings && !wasCancelled && parent.cancellation === outcome) counts.siblingFailures++
    settle(outcome)
  }

  #cancel({ model, group }: Group): void {
    const reason = this.#nextId()
    this.#run.trace.record('cancel', { group: model.id, reason })
    if (model.cancellation === undefined && model.liveCount > 0) this.#run.counts.cancellations++
    model.cancel(String(reason))
    group.cancel(reason)
  }

  #interrupt(): void {
    const [{ model }] = this.#groups
    const reason = this.#nextId()
    this.#run.trace.record('interrupt', { group: model.id, reason })
    if (model.liveCount > 0) this.#run.counts.interruptions++
    model.cancel(String(reason))
    this.#source.interrupt(reason)
  }

  #join({ model, join }: Group): void {
    if (model.joined) return
    this.#run.trace.record('join', { group: model.id })
    model.join()
    join()
  }

  async #check(): Promise<void> {
    // Outcomes pass through every nested group within the turn.
    await nextTurn()
    for (const { model } of [...this.#children, ...this.#groups]) {
      const actual = this.#outcomes.get(model)
      if (actual === model.outcome) continue
      const expected = model.outcome === undefined ? 'be pending' : `end with ${model.outcome}`
      const received = actual === undefined ? 'is pending' : `ended with ${actual}`
      throw new Error(`Expected ${model.kind} ${model.id} to ${expected}, but it ${received}`)
    }
  }
}

export function taskGroupTrees({
  size,
  create = createTaskGroup,
}: TaskGroupWorkloadOptions): Workload {
  return {
    name: 'task-group-trees',
    description: 'Fail, cancel, join and release the children of nested groups at random',
    minimum: size,
    seed: 174n,
    async run({ seed, trace }): Promise<WorkloadReport> {
      const run: Run = {
        create,
        random: createSeededRandom(seed),
        trace,
        probe: createRetentionProbe(),
        counts: createCounts(),
        finished: [],
        children: 0,
      }
      // Groups keep their failures, and V8 keeps every caller of an error until its stack is read.
      const { stackTraceLimit } = Error
      Error.stackTraceLimit = 0
      try {
        while (run.children < size) await new Tree(run).run()
      } finally {
        Error.stackTraceLimit = stackTraceLimit
      }

      trace.record('quiescent', { ...run.counts, groups: run.finished.length })
      const missing = Object.entries(run.counts).find(([, count]) => count === 0)
      if (missing) throw new Error(`The run had no ${missing[0]}`)
      const retained = await verifyRetained({ probe: run.probe, trace })
      // Joining again also keeps the groups reachable until the count is taken.
      await Promise.allSettled(run.finished.map((group) => group.join()))
      return { operations: run.children, retained }
    },
  }
}
