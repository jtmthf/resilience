import type { RandomSource } from '@resiliencejs/schedule'
import { createSeededRandom } from '@resiliencejs/schedule/testing'
import {
  ClosedError,
  TaskGroup,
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
  GroupRules,
  SUCCESS,
  type ChildRules,
  type Outcome,
} from '../task-group-model.ts'
import type { FailureTrace } from '../trace.ts'
import { verifyRetained } from '../verify.ts'
import type { TaskGroupWorkloadOptions } from './task-group-children.ts'

/** Random actions on one tree before it is drained. */
const ACTIONS_PER_TREE = 40
const MAX_DEPTH = 3

interface Child {
  readonly rules: ChildRules
  readonly settle: (outcome: Outcome) => void
  /** Ends the work that outlives the outcome of a tracked child. */
  readonly finish: () => void
}

interface StartedChild extends Omit<Child, 'rules'> {
  readonly ended: Promise<void>
}

type HandleOutcome = Awaited<TrackableHandle<void>['outcome']>

interface Group {
  readonly rules: GroupRules
  readonly depth: number
  readonly group: TaskGroup
  readonly join: () => void
}

function outcomeOf(reason: unknown): Outcome {
  if (reason instanceof AggregateError) return combined(reason.errors.map(outcomeOf))
  // Failures carry their identifier as the message.
  return reason instanceof Error ? reason.message : describeValue(reason)
}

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

/** Acts at random on one root group and those nested in it, and compares each step with the rules. */
class Tree {
  readonly #run: Run
  readonly #source: InterruptionSource
  readonly #groups: [Group, ...Group[]]
  readonly #children: Child[] = []
  readonly #outcomes = new Map<ChildRules | GroupRules, Outcome>()
  #lastId = 0

  constructor(run: Run) {
    this.#run = run
    this.#source = createRandomSource(run.random)
    const rules = new GroupRules({ id: this.#nextId(), cancelsSiblings: this.#chance(0.5) })
    run.trace.record('root', {
      group: rules.id,
      cancelsSiblings: rules.cancelsSiblings,
      source: this.#source.kind,
    })
    const group = this.#createGroup(rules, this.#source.waitOptions)
    const join = (): void => this.#observe(rules, group.join())
    this.#groups = [{ rules, depth: 1, group, join }]
  }

  async run(): Promise<void> {
    const [{ rules: root }] = this.#groups
    for (let action = 0; action < ACTIONS_PER_TREE && !root.closed; action++) {
      this.#act()
      await this.#check()
    }
    // Spawning into the closed root must fail without calling the work.
    if (root.closed) this.#spawn(this.#groups[0])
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
    const unfinished = this.#groups.find(({ rules }) => rules.outcome === undefined)
    if (unfinished) throw new Error(`Group ${unfinished.rules.id} never finished`)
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

  #createGroup(rules: GroupRules, interruption: TaskGroupOptions): TaskGroup {
    const failureMode = rules.cancelsSiblings ? 'cancel' : 'collect'
    return this.#run.create({ ...interruption, failureMode })
  }

  #observe(rules: ChildRules | GroupRules, ended: Promise<unknown>): void {
    ended.then(
      () => this.#outcomes.set(rules, SUCCESS),
      (reason: unknown) => this.#outcomes.set(rules, outcomeOf(reason)),
    )
  }

  /** Returns whether a closed group refused a child, as it must. */
  #refuses({ rules, group }: Group): boolean {
    if (!rules.closed) return false
    this.#run.trace.record('refuse', { group: rules.id })
    const work = { called: false }
    try {
      group
        .spawn(() => {
          work.called = true
        })
        .catch(() => {})
    } catch (error) {
      if (!(error instanceof ClosedError)) throw error
      if (work.called) throw new Error(`Closed group ${rules.id} called the work`)
      this.#run.counts.refusals++
      return true
    }
    throw new Error(`Closed group ${rules.id} accepted a child`)
  }

  #spawn(target: Group): void {
    if (this.#refuses(target)) return
    const id = this.#nextId()
    const [cooperative, tracked] = [this.#chance(0.5), this.#chance(0.4)]
    this.#run.trace.record('spawn', { group: target.rules.id, child: id, cooperative, tracked })
    const rules = target.rules.add({ id, cooperative, tracked })
    const { ended, ...controls } = tracked
      ? this.#startTracked(target.group, cooperative)
      : this.#startSpawned(target.group, cooperative)
    this.#run.children++
    this.#run.probe.track(ended)
    this.#observe(rules, ended)
    const child: Child = { rules, ...controls }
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
    if (target.depth === MAX_DEPTH || this.#refuses(target)) return
    const { rules: parent, depth } = target
    const rules = new GroupRules({
      id: this.#nextId(),
      parent,
      cancelsSiblings: this.#chance(0.5),
    })
    this.#run.trace.record('nest', {
      group: parent.id,
      nested: rules.id,
      cancelsSiblings: rules.cancelsSiblings,
    })
    const joined = Promise.withResolvers<void>()
    const ended = target.group.spawn(({ signal }) => {
      const group = this.#createGroup(rules, { signal })
      const join = (): void => joined.resolve(group.join())
      this.#groups.push({ rules, depth: depth + 1, group, join })
      return joined.promise
    })
    this.#run.children++
    this.#run.counts.nested++
    this.#run.probe.track(ended)
    this.#observe(rules, ended)
  }

  /** Returns whether a child was left to release. */
  #releaseAny(): boolean {
    const child = this.#pick(this.#children.filter(({ rules }) => rules.parent.isLive(rules)))
    if (child === undefined) return false
    this.#release(child)
    return true
  }

  #release({ rules, settle, finish }: Child): void {
    const { id, parent } = rules
    const { counts, trace } = this.#run
    const wasCancelled = parent.cancellation !== undefined
    if (wasCancelled) counts.lateSettlements++
    if (rules.outcome !== undefined) {
      trace.record('finish', { child: id })
      parent.finish(rules)
      finish()
      return
    }
    const outcome = this.#chance(0.8) ? SUCCESS : String(this.#nextId())
    trace.record('settle', { child: id, outcome })
    parent.settle(rules, outcome)
    if (!wasCancelled && parent.cancellation === outcome) counts.siblingFailures++
    settle(outcome)
  }

  #cancel({ rules, group }: Group): void {
    const reason = this.#nextId()
    this.#run.trace.record('cancel', { group: rules.id, reason })
    this.#run.counts.cancellations++
    rules.cancel(String(reason))
    group.cancel(reason)
  }

  #interrupt(): void {
    const [{ rules }] = this.#groups
    const reason = this.#nextId()
    this.#run.trace.record('interrupt', { group: rules.id, reason })
    this.#run.counts.interruptions++
    rules.cancel(String(reason))
    this.#source.interrupt(reason)
  }

  #join({ rules, join }: Group): void {
    if (rules.joined) return
    this.#run.trace.record('join', { group: rules.id })
    rules.join()
    join()
  }

  async #check(): Promise<void> {
    // Outcomes pass through every nested group within the turn.
    await nextTurn()
    for (const { rules } of [...this.#children, ...this.#groups]) {
      const actual = this.#outcomes.get(rules)
      if (actual === rules.outcome) continue
      const expected = rules.outcome === undefined ? 'be pending' : `end with ${rules.outcome}`
      const received = actual === undefined ? 'is pending' : `ended with ${actual}`
      throw new Error(`Expected ${rules.kind} ${rules.id} to ${expected}, but it ${received}`)
    }
  }
}

export function taskGroupTrees({
  size,
  create = (options): TaskGroup => new TaskGroup(options),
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
