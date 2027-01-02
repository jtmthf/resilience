# @resiliencejs/admission

Pass values from producers to consumers with explicit ownership, [limit how much work runs and waits](#admission-gates),
[wait for work to finish](#draining) before maintenance, and [shut an application down](#shutting-down) in order. Everything here works without execution policies and behaves the same on every
supported host.

Install with
`npm install @resiliencejs/admission @resiliencejs/sync @resiliencejs/cancellation @resiliencejs/time` and use
ESM imports.

## Queues

`Queue<T>` gives each value to exactly one consumer. Values leave in the order they were enqueued,
unless you [choose another](#choosing-what-leaves-first), and waiting consumers are served in the order they arrived.

```ts
import { Queue } from '@resiliencejs/admission'
import type { WaitOptions } from '@resiliencejs/sync'

export interface Mail {
  readonly to: string
  readonly text: string
}

/** Accepts mail and lets workers send it one at a time, oldest first. */
export class Outbox {
  readonly #mail: Queue<Mail>

  /** `save` receives the mail that nobody will send after {@link abandon}. */
  constructor(save: (mail: Mail) => void | Promise<void>) {
    this.#mail = new Queue<Mail>({
      onDiscard: save,
      onEvent: (event) => {
        if (event.type === 'discard.failed') console.error('Lost mail', event.error)
      },
    })
  }

  /** Mail that no worker has taken yet. */
  get unsent(): number {
    return this.#mail.snapshot().buffered
  }

  /** Accepts the mail unless the caller was already interrupted or the outbox was closed. */
  async submit(mail: Mail, options?: WaitOptions): Promise<void> {
    await this.#mail.enqueue(mail, options)
  }

  /**
   * Sends mail until the outbox is closed and empty. Interrupting one worker
   * leaves the rest of the mail to the others.
   */
  async work(send: (mail: Mail) => Promise<void>, options?: WaitOptions): Promise<void> {
    for await (const mail of this.#mail.items(options)) await send(mail)
  }

  /** Refuses new mail. Workers finish once they have sent the rest. */
  close(): void {
    this.#mail.close()
  }

  /** Stops workers after the mail they are sending and saves the rest. */
  abandon(): void {
    this.#mail.dispose()
  }
}
```

The [tested example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/queue-example.ts)
runs on every supported host.

- `tryEnqueue(value)` and `tryDequeue()` act at once. `tryDequeue()` returns
  `{ kind: 'item', value }`, `{ kind: 'empty' }` or, once no value can follow, `{ kind: 'closed' }`.
  A queued `undefined` or `null` is never mistaken for an empty queue.
- `dequeue()` waits for a value and resolves to the same `{ kind: 'item', value }`. Values pass
  through unchanged, even promises.
- Without a [capacity](#bounding-a-queue), a queue accepts every value and `enqueue()` never waits. Unlike
  `tryEnqueue()`, it refuses a value from a caller that was already interrupted.
- Nobody overtakes a waiting consumer. An abort listener that calls `tryDequeue()` while the queue is
  passing a value on sees `empty` if earlier consumers still wait.

Give the constructor a type argument, as in `new Queue<Mail>()`, or annotate the parameter of
`onDiscard`. Nothing else says what an empty queue will hold.

### Bounding a queue

Set a `capacity` to limit what the queue holds when producers are faster than consumers.

```ts
import { Queue } from '@resiliencejs/admission'
import type { WaitOptions } from '@resiliencejs/sync'

export interface Upload {
  readonly name: string
  readonly bytes: Uint8Array
}

export interface UploadLimits {
  readonly maxUploads: number
  readonly maxBytes: number
}

/** Holds uploads in memory until they are stored, within limits on their number and total size. */
export class UploadBuffer {
  readonly #uploads: Queue<Upload>

  constructor({ maxUploads, maxBytes }: UploadLimits) {
    this.#uploads = new Queue<Upload>({
      capacity: { count: maxUploads, weight: maxBytes },
      // A weight is at least 1, even for an empty file.
      weight: ({ bytes }) => Math.max(1, bytes.length),
      // Each waiting sender holds one more upload in memory.
      waiters: { producers: 2 },
    })
  }

  /** Waits for space, so that senders slow down to the pace of storage. Rejects if too many already wait. */
  async add(upload: Upload, options?: WaitOptions): Promise<void> {
    await this.#uploads.enqueue(upload, options)
  }

  /** Accepts the upload only if there is space now. */
  offer(upload: Upload): boolean {
    return this.#uploads.tryEnqueue(upload).kind === 'accepted'
  }

  /** Stores uploads until the buffer is closed and empty. */
  async store(save: (upload: Upload) => Promise<void>, options?: WaitOptions): Promise<void> {
    for await (const upload of this.#uploads.items(options)) await save(upload)
  }

  /** Refuses new uploads, including those of waiting senders. */
  close(): void {
    this.#uploads.close()
  }
}
```

The [tested example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/bounded-queue-example.ts)
runs on every supported host.

| Option              | Limit                                                                                                                     |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `capacity.count`    | Values in the queue. Zero [holds none](#handing-values-over-directly)                                                     |
| `capacity.weight`   | What those values weigh together                                                                                          |
| `waiters.producers` | Producers waiting for space. Defaults to `capacity.count`. Required if that is zero or absent, invalid if nobody can wait |
| `waiters.consumers` | Consumers and iterators waiting for a value. Unlimited by default                                                         |

- `weight(value)` returns a positive safe integer. It is called once per enqueue. Values weigh 1 without it.
- When a value does not fit, `enqueue()` waits and `tryEnqueue()` returns `{ kind: 'full' }`, unless you
  [choose otherwise](#choosing-what-overflows). The producer owns the value until the queue accepts it.
- Producers are served in arrival order. A light value waits behind a heavy one that arrived earlier, and
  `tryEnqueue()` reports `full` while anyone waits.
- A value heavier than `capacity.weight` could never fit, so both calls refuse it at once with a `RangeError`.
- Every waiting producer holds a value too. Up to `capacity.count` plus `waiters.producers` values can be
  in memory.
- One caller too many is refused with a `WaiterLimitError`. The limits apply only to callers that would have
  to wait. With `producers: 0`, `enqueue()` never waits.

### Choosing what overflows

A value overflows if it would have to wait: it does not fit, or earlier producers still wait. `overflow` decides
what happens to it.

| `overflow`           | A value that overflows                                                                    | `tryEnqueue()`            | `enqueue()`                     |
| -------------------- | ----------------------------------------------------------------------------------------- | ------------------------- | ------------------------------- |
| `'wait'` (default)   | Waits for space                                                                           | `full`                    | Waits                           |
| `'reject'`           | Stays with its producer                                                                   | `full`                    | Rejects with a `QueueFullError` |
| `'discard-incoming'` | Is passed to `onDiscard`                                                                  | `discarded`               | Resolves to `discarded`         |
| `'evict-oldest'`     | Replaces as many of the oldest values as it takes to fit                                  | `accepted`                | Resolves to `accepted`          |
| `'evict-lowest'`     | Replaces as many of the lowest priorities as it takes to fit, or is passed to `onDiscard` | `accepted` or `discarded` | Resolves to either              |
| A function           | Whichever of these the function chooses for it                                            | Any of these              | Any of these                    |

If `enqueue()` rejects, the producer still owns the value. If it resolves, even to `{ kind: 'discarded' }`, the
queue took responsibility for it. Discarded values go to `onDiscard` with the reason `'overflow'`.

`'evict-lowest'` needs an [`order`](#choosing-what-leaves-first) with a `priority` and no comparator.

- It evicts only priorities lower than that of the incoming value, starting with the lowest and, among equal ones,
  with the newest. If all of those together would not make enough room, it evicts nothing and discards the
  incoming value.
- If priorities [age](#letting-priorities-age), it goes by what they have grown to.
- If the `priority` function fails, the enqueue fails and nothing is evicted or discarded.

A function sees the `incoming` entry and the `buffered` ones, oldest first, each with its `value` and `weight`.
It returns one of these actions:

- `{ kind: 'wait' }`, `{ kind: 'reject' }` or `{ kind: 'discard' }`
- `{ kind: 'evict', entries }`, to replace some of the `buffered` entries

```ts
import { Queue, type OverflowAction, type QueueEntry } from '@resiliencejs/admission'

export interface Warmup {
  readonly key: string
  readonly cost: number
  readonly urgent: boolean
}

/** Plans which cache entries to load, up to a total cost. Urgent ones replace optional ones. */
export class CacheWarmer {
  readonly #plan: Queue<Warmup>

  /** `skip` receives each entry that was offered or planned but will not be loaded. */
  constructor(maxCost: number, skip: (warmup: Warmup) => void) {
    this.#plan = new Queue<Warmup>({
      capacity: { weight: maxCost },
      weight: ({ cost }) => cost,
      // The strategy never lets a producer wait.
      waiters: { producers: 0 },
      overflow({ incoming, buffered }): OverflowAction<Warmup> {
        if (!incoming.value.urgent) return { kind: 'discard' }
        const planned = buffered.reduce((total, { weight }) => total + weight, 0)
        let excess = planned + incoming.weight - maxCost
        const entries: QueueEntry<Warmup>[] = []
        for (const entry of buffered) {
          if (excess <= 0) break
          if (entry.value.urgent) continue
          entries.push(entry)
          excess -= entry.weight
        }
        return excess > 0 ? { kind: 'reject' } : { kind: 'evict', entries }
      },
      onDiscard: skip,
    })
  }

  /** Returns false if the plan is full of urgent work. The caller then decides what to do with the entry. */
  plan(warmup: Warmup): boolean {
    return this.#plan.tryEnqueue(warmup).kind !== 'full'
  }

  /** Accepts no more entries and loads the planned ones. */
  async load(warm: (key: string) => Promise<void>): Promise<void> {
    this.#plan.close()
    for await (const { key } of this.#plan) await warm(key)
  }
}
```

The [tested example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/overflow-example.ts)
runs on every supported host.

- An eviction takes effect as a whole or not at all. If the entries do not make enough room, the enqueue fails
  with a `RangeError`. It fails with a `TypeError` if there are none, one is repeated or no longer buffered, or the
  action is invalid in another way. If the function throws, the enqueue fails with that error. The queue and
  `onDiscard` are unaffected each time.
- The function has to decide synchronously. If it, or a listener or observer it triggers, tries to enqueue,
  dequeue, close or dispose meanwhile, that call fails with an error. `snapshot()` works, and waits can still be
  interrupted. If the function interrupts its own `enqueue()`, the value stays with the producer.
- It decides once for each value. One that starts to wait is accepted once it fits and its turn comes.
- An eviction lets a value pass producers that already wait. They keep their order and use any space that is left.
  A function that keeps evicting can make them wait forever.
- The function needs `waiters.producers` wherever waiting does. The other strategies never let a producer wait, so
  they refuse that option.
- [Without a buffer](#handing-values-over-directly), a value overflows if no consumer waits. There is nothing to
  evict, so `'evict-oldest'` and `'evict-lowest'` are invalid.

A value that is being passed to a waiting consumer still takes up space. If it fills the queue, or the queue has no
buffer, a value that an abort listener, clock or observer enqueues at that moment overflows, although another
consumer may wait. `enqueue()` can then still wait its turn, but every other strategy applies at once, and
`'evict-oldest'` or `'evict-lowest'` can evict the value being passed on. Use `queueMicrotask()` to enqueue after the handoff instead.

Do not enqueue a value again from `onDiscard` if that would evict another or discard it again. Each discard would
cause the next.

### Choosing what leaves first

Set `order` to let some values overtake others. Pass a `priority` function to serve larger numbers first, as in
`order: { priority: (job) => (job.urgent ? 10 : 0) }`, or a comparator for anything else. This one serves the
earliest deadline first:

```ts
import { Queue } from '@resiliencejs/admission'
import type { WaitOptions } from '@resiliencejs/sync'
import { MonotonicInstant } from '@resiliencejs/time'

export interface Render {
  readonly page: string
  /** When the page is needed. All jobs have to use the same clock. */
  readonly due: MonotonicInstant
}

/** Renders pages in the order they are needed, and those needed at the same time in the order they were requested. */
export class RenderQueue {
  readonly #jobs = new Queue<Render>({
    order: { compare: (left, right) => MonotonicInstant.compare(left.due, right.due) },
  })

  /** Throws if the due time comes from another clock. The queue is unaffected. */
  request(job: Render): void {
    this.#jobs.tryEnqueue(job)
  }

  /** Renders the most pressing page each time until the queue is closed and empty. */
  async work(render: (page: string) => Promise<void>, options?: WaitOptions): Promise<void> {
    for await (const { page } of this.#jobs.items(options)) await render(page)
  }

  close(): void {
    this.#jobs.close()
  }
}
```

The [tested example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/order-example.ts)
runs on every supported host.

- Values that rank the same leave in the order they arrived.
- `priority(value)` returns a finite number, which can be negative. `undefined` counts as zero.
- `compare(left, right)` works as for `Array.prototype.sort`. A negative number lets `left` leave first. It also
  receives the metadata of each value, `compare(left, right, leftMetadata, rightMetadata)`, with its `weight`, its
  `priority` and its `arrival`, a number that grows with each accepted value. With both functions, `compare`
  decides alone and `priority` only supplies the metadata.
- Both functions run when the queue accepts a value, which for a waiting producer is when its turn comes. They
  never run to deliver a value. Do not change what they depend on while the queue holds the value.
- If either function throws or returns something invalid, the enqueue fails with that error, or with a `TypeError`
  or `RangeError`. The producer keeps the value and nothing is evicted. If the producer was waiting, only its own
  `enqueue()` fails.
- Both functions have to answer synchronously. If one, or a listener or observer it triggers, tries to enqueue,
  dequeue, close or dispose meanwhile, that call fails with an error. `snapshot()` works. Interrupting an
  `enqueue()` that is already being accepted without a wait comes too late.
- Producers and consumers are still served in the order they started to wait. The order affects only values that
  the queue holds, so an urgent one waits its turn for space.
- Values that keep being overtaken can stay forever, unless their [priorities age](#letting-priorities-age).
- To hold values back or decide as time passes, [write a scheduler](#scheduling-by-your-own-rules).
- `'evict-oldest'`, the `buffered` entries of an [overflow function](#choosing-what-overflows) and disposal still
  go by arrival.
- [Without a buffer](#handing-values-over-directly) there is nothing to order, so `order` is invalid.

### Letting priorities age

Set `ageByOneEvery` to a duration to raise the priority of a value by one for each such duration that it has been
in the queue. The priority rises continuously, not in steps.

```ts
import { Queue } from '@resiliencejs/admission'
import type { WaitOptions } from '@resiliencejs/sync'
import type { Clock } from '@resiliencejs/time'

export interface Ticket {
  readonly id: string
  readonly severity: 'outage' | 'bug' | 'question'
}

export interface SupportDeskOptions {
  readonly maxTickets: number
  /** Receives each ticket that has to go elsewhere, because more pressing ones fill the desk. */
  readonly refer: (ticket: Ticket) => void | Promise<void>
  /** Measures how long tickets wait. Tests can control it. */
  readonly time?: Pick<Clock, 'monotonicNow'> | undefined
}

const priorities = { outage: 4, bug: 1, question: 0 }

/** Answers the most pressing tickets first, without making the others wait forever. */
export class SupportDesk {
  readonly #tickets: Queue<Ticket>

  constructor({ maxTickets, refer, time }: SupportDeskOptions) {
    this.#tickets = new Queue<Ticket>({
      capacity: { count: maxTickets },
      // After four hours, a question is as pressing as a new outage.
      order: { priority: ({ severity }) => priorities[severity], ageByOneEvery: '1h' },
      overflow: 'evict-lowest',
      onDiscard: refer,
      time,
    })
  }

  /** Returns false if the desk is full of tickets that are at least as pressing. This one is then referred. */
  open(ticket: Ticket): boolean {
    return this.#tickets.tryEnqueue(ticket).kind === 'accepted'
  }

  /** Answers tickets until the desk is closed and none are left. */
  async work(answer: (ticket: Ticket) => Promise<void>, options?: WaitOptions): Promise<void> {
    for await (const ticket of this.#tickets.items(options)) await answer(ticket)
  }

  close(): void {
    this.#tickets.close()
  }
}
```

The [tested example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/aging-example.ts)
runs on every supported host.

A value can be overtaken only by those that arrive before it has made up the difference in priority. With an
interval of one hour, a priority of 0 is behind a priority of 4 for four hours and ahead of any that arrive later.
Every value is therefore delivered eventually, as long as:

- consumers keep taking values
- `priority` never returns more than some fixed maximum. One that grows with time, such as a timestamp, can
  outrun the aging
- only finitely many values arrive in any period
- the value is not evicted. `'evict-lowest'` can still evict an old one for others that rank higher

How long that takes depends on how many values arrive in the meantime and how fast consumers are.

- All priorities rise at the same rate, so the order of two values never changes while both wait. The queue reads
  the clock once for each value, when it is about to accept it, and never to deliver one.
- Values that have become equal leave in the order they arrived. Priorities count to the nearest nanosecond of
  waiting that they are worth, so a smaller difference is a tie. Priorities worth more than 104 days are rounded to
  about 16 digits, so prefer small ones to timestamps.
- A value ages from when the queue accepts it. The time that its producer waited for space does not count.
- Pass `time` to use another monotonic clock, such as a virtual one in tests. It must never go back. If it fails,
  the enqueue fails and the producer keeps the value.
- A priority that is too large to convert to nanoseconds is refused with a `RangeError`.
- Aging needs a `priority`. It is invalid with `compare`, which decides alone.

### Scheduling by your own rules

Set `order: { schedule }` to decide about every delivery yourself. The function can also hold all values back, until
the queue changes or until a later time, without polling.

```ts
import { Queue, type SchedulerView, type ScheduleDecision } from '@resiliencejs/admission'
import type { WaitOptions } from '@resiliencejs/sync'
import { MonotonicInstant, type Clock, type Duration, type Timer } from '@resiliencejs/time'

export interface Reminder {
  readonly text: string
  /** How long after it was added the reminder is due. */
  readonly delay: Duration
}

/** Picks the reminder that is due first, or sleeps until then. */
function earliest({ eligible, now }: SchedulerView<Reminder>): ScheduleDecision<Reminder> {
  const due = eligible.map((entry) => ({ entry, at: entry.enqueuedAt.add(entry.value.delay) }))
  const [first] = due.toSorted((left, right) => MonotonicInstant.compare(left.at, right.at))
  if (first === undefined) return { kind: 'wait' }
  const { entry, at } = first
  return MonotonicInstant.compare(at, now) > 0 ? { kind: 'wake', at } : { kind: 'select', entry }
}

/** Delivers each reminder once it is due. */
export class Reminders {
  readonly #reminders: Queue<Reminder>

  /** Tests can control the time. */
  constructor(time?: Pick<Clock, 'monotonicNow'> & Timer) {
    this.#reminders = new Queue<Reminder>({ order: { schedule: earliest }, time })
  }

  add(reminder: Reminder): void {
    this.#reminders.tryEnqueue(reminder)
  }

  /** Delivers reminders until none are left after {@link close}. */
  async deliver(notify: (text: string) => Promise<void>, options?: WaitOptions): Promise<void> {
    for await (const { text } of this.#reminders.items(options)) await notify(text)
  }

  /** Accepts no more reminders. Those that are left are still delivered when they are due. */
  close(): void {
    this.#reminders.close()
  }
}
```

The [tested example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/schedule-example.ts)
runs on every supported host.

The queue calls `schedule({ eligible, now, closed })` when a consumer could receive a value. `eligible` lists the
values it holds, oldest first, each as an entry with its `value`, its `weight` and `enqueuedAt`, when the queue
accepted it. `now` is the instant to decide by, and `closed` tells whether nothing else will arrive. Return one of:

| Decision                    | What the queue does                                                                                      |
| --------------------------- | -------------------------------------------------------------------------------------------------------- |
| `{ kind: 'select', entry }` | Delivers the value of this entry of `eligible`                                                           |
| `{ kind: 'wake', at }`      | Delivers nothing. Decides again at this `MonotonicInstant`, which is later than `now`, or after a change |
| `{ kind: 'wait' }`          | Delivers nothing. Decides again after a change: a value arrives or leaves, or the queue closes           |

While values are held back, `tryDequeue()` returns `{ kind: 'empty' }` and `dequeue()` waits.

You are responsible for progress. The queue does not notice values that are never selected:

- Consumers wait for as long as the function returns `wait`, even on a closed queue. Select what is left once
  `closed` is true, or ask for a wake-up.
- To age values, compare `now` with `enqueuedAt`. If the result can change with time alone while every value is held
  back, ask for a wake-up at that time.
- A wake-up can be late, but does not come early. Each one costs a timer, so do not ask for many in quick succession.
- The function sees every value each time. With many values, a [priority or comparator](#choosing-what-leaves-first)
  is faster.

The queue takes care of the rest. Consumers are served in the order they started to wait. An interrupted one receives
nothing, even if the function interrupts it. An `enqueue()` that needs no wait
is different: if the function interrupts it, that comes too late. The timer is cancelled once nobody waits.

The function has to answer synchronously and depend only on its argument. If it, or a listener or observer it
triggers, tries to enqueue, dequeue, close or dispose meanwhile, that call fails with an error. If it throws or its
decision is invalid, what happens depends on why the queue asked:

| The queue asked because of                        | What fails                                                                                                      |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| A `dequeue()` or `tryDequeue()` with nobody ahead | That call. The values stay                                                                                      |
| A value that arrives while a consumer waits       | Its `enqueue()` or `tryEnqueue()`. The producer keeps the value, nothing is evicted and consumers go on waiting |
| A wake-up, a value that left or `close()`         | The scheduler, for good                                                                                         |

In the last case no caller can be told, so every waiting `enqueue()` and `dequeue()` rejects with the error. `onEvent`
receives `scheduler.failed` with it, and `snapshot().failed` is `true`. Later calls to dequeue fail with
the same error, and so do those to enqueue until the queue is closed. The queue keeps its values, and `dispose()` passes them to `onDiscard`. `close()` itself never fails.

- An invalid decision is a `TypeError`, or a `RangeError` for a wake-up that is not later than `now`.
- `time` supplies `now` and starts the timers, so it needs `schedule` as well as `monotonicNow`. A virtual clock has
  both. If reading it fails, that counts as a failure of the function.
- `schedule` is invalid with `priority`, `compare` or `ageByOneEvery`, with `'evict-lowest'` and
  [without a buffer](#handing-values-over-directly).
- With [`fairBy`](#sharing-between-groups), the function chooses among the values of one group at a time.

### Sharing between groups

Set `fairBy` to stop one tenant, user or kind of work from filling every delivery. The groups that have values in the
queue take turns, and `share` sets how much each may deliver in its turn, by weight.

```ts
import { Queue } from '@resiliencejs/admission'
import type { WaitOptions } from '@resiliencejs/sync'

export interface Generation {
  readonly tenant: string
  readonly prompt: string
  /** The most tokens that it can take. */
  readonly tokens: number
  readonly interactive: boolean
}

export interface GenerationBacklogOptions {
  /** Limits what waits here, in tokens. */
  readonly maxTokens: number
  /** Tenants that receive three times the tokens of others. */
  readonly premium: ReadonlySet<string>
}

/** Shares a model between tenants by tokens, so that nobody can keep it busy alone. */
export class GenerationBacklog {
  readonly #generations: Queue<Generation>

  constructor({ maxTokens, premium }: GenerationBacklogOptions) {
    this.#generations = new Queue<Generation>({
      capacity: { weight: maxTokens },
      weight: ({ tokens }) => tokens,
      overflow: 'reject',
      order: {
        fairBy: ({ tenant }) => tenant,
        // A turn is worth 3,000 or 1,000 tokens.
        share: ({ tenant }) => (premium.has(tenant) ? 3_000 : 1_000),
        // Only among the generations of one tenant.
        priority: ({ interactive }) => (interactive ? 1 : 0),
      },
    })
  }

  /** How many tenants have generations waiting. */
  get tenants(): number {
    return this.#generations.snapshot().activeGroups
  }

  /** Returns false if too much is waiting already. */
  request(generation: Generation): boolean {
    return this.#generations.tryEnqueue(generation).kind === 'accepted'
  }

  /** Generates one after another until the backlog is closed and empty. */
  async work(
    generate: (generation: Generation) => Promise<void>,
    options?: WaitOptions,
  ): Promise<void> {
    for await (const generation of this.#generations.items(options)) await generate(generation)
  }

  close(): void {
    this.#generations.close()
  }
}
```

The [tested example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/fair-example.ts)
runs on every supported host.

- `fairBy(value)` returns the group. Groups are told apart like the keys of a `Map`, so return a string or a number, or
  the same object each time. A promise is refused with a `TypeError`.
- `share(value)` returns the weight that a turn is worth, a positive safe integer, or `undefined` for 1. The queue asks
  for the first value of a group that has no others, and keeps the answer until the group has none left. Let it depend
  only on the group.
- Add `priority`, `ageByOneEvery`, `compare` or `schedule` to choose among the values of one group. They never affect
  other groups. Without any, those values leave in the order they arrived.

This is weighted deficit round robin. Each turn adds the share of the group to its credit, and the group delivers values
for as long as the credit covers their weight. What is left is saved for its later turns, so even a value that weighs
more than many turns are worth is delivered in the end. A group without values loses its credit, and the queue forgets
it. A group that returns takes its turn after the others.

While two groups both have values to deliver, the weight that each delivers divided by its share differs by at most one
turn plus, for each of them, its heaviest value divided by its share. This holds over any period, however many values
either has. To keep it small:

- Choose shares about as large as typical values are heavy. Shares of 1 and 2 do the same as 1,000 and 2,000 in the long
  run, but large shares deliver many light values of one group in a row, and small ones make the queue look at every
  group to deliver a heavy value.
- Fairness is measured in weight, not in the time that consumers take. Weigh values by what they cost if that differs.

A group waits at most for the turns of the others, so its next value is delivered eventually, as long as:

- consumers keep taking values
- the number of groups, their shares and the weights are limited
- the value is not evicted. `'evict-oldest'` goes by arrival in all groups
- the rest of the order does not hold it back. Within a group, priorities can let one value wait forever unless they
  [age](#letting-priorities-age)

The queue shares deliveries, not its space. Producers wait in the order they arrived, so a group that fills a bounded
queue delays those of others. Limit what each group can add if that matters, or evict from the largest group with an
[overflow function](#choosing-what-overflows).

- A `schedule` function is asked about one group at a time, in the order of their turns, until it is clear which can
  deliver next. Every call for one decision has the same `now`. A group whose values are all held back is passed over. It
  saves no credit meanwhile, and loses what is left of its turn if that had begun. If all groups are held back, the earliest wake-up counts.
- Only deliveries count towards the share of a group, not evictions, discards or consumers that are interrupted.
- `fairBy` and `share` run when the queue accepts a value, and are subject to the same rules as `priority`. If one fails,
  only that enqueue does.
- `fairBy` is invalid with `'evict-lowest'`, because the priorities of different groups cannot be compared, and
  [without a buffer](#handing-values-over-directly).

### Handing values over directly

With a `capacity` of `{ count: 0 }`, the queue never owns a value. `enqueue()` resolves once a consumer has
taken the value, so a producer knows that somebody else is responsible for it.

```ts
import { Queue } from '@resiliencejs/admission'
import type { WaitOptions } from '@resiliencejs/sync'

export interface Order {
  readonly id: string
}

/** Hands orders straight to couriers. An order never waits here without someone being responsible for it. */
export class Dispatch {
  readonly #orders = new Queue<Order>({
    capacity: { count: 0 },
    // How many callers may wait for a courier.
    waiters: { producers: 2 },
  })

  /** Resolves once a courier has the order. If it rejects, none has, and the caller can assign it elsewhere. */
  async assign(order: Order, options?: WaitOptions): Promise<void> {
    await this.#orders.enqueue(order, options)
  }

  /** Assigns the order only if a courier is free now. */
  tryAssign(order: Order): boolean {
    return this.#orders.tryEnqueue(order).kind === 'accepted'
  }

  /** Delivers one order after another until the dispatch closes. */
  async work(deliver: (order: Order) => Promise<void>, options?: WaitOptions): Promise<void> {
    for await (const order of this.#orders.items(options)) await deliver(order)
  }

  /** Refuses new orders, including those of waiting callers. */
  close(): void {
    this.#orders.close()
  }
}
```

The [tested example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/rendezvous-example.ts)
runs on every supported host.

- Either side waits for the other. Both are served in the order they started to wait, and both calls succeed at
  the same moment.
- `tryEnqueue()` returns `{ kind: 'full' }` unless a consumer waits. `tryDequeue()` returns `{ kind: 'empty' }`
  unless a producer waits.
- Set `waiters.producers`, which has no default here. With `producers: 0`, `enqueue()` succeeds only if a
  consumer waits.
- An interruption before the handoff leaves the value with its producer. One that comes later changes
  nothing for either side.
- A consumer owns the value even if it fails to process it. The producer is not told.
- Closing leaves every value with its producer. There is nothing to deliver or to pass to `onDiscard`.
- `capacity.weight` is invalid, because nothing is held. The `weight` function has no effect on capacity.
- Abort listeners, clocks and observers that use the queue during a handoff find no peer, even if one waits.
  Their `tryEnqueue()` reports `full` and their `tryDequeue()` reports `empty`. Their `enqueue()` or `dequeue()`
  has to wait, so it needs a place within the limits. It is served right after the handoff if a peer still
  waits for it, and can be ahead of the call that ran the listener if that call has yet to start waiting.

Without a capacity, a queue is the opposite. It accepts every value and never makes a producer wait.

### Limiting time

Producers, values and consumers each have a limit of their own. `maxWait` ends a wait, and `item` sets when a value
that the queue has accepted expires.

```ts
import { Queue, WaitExpiredError, type QueueOptions } from '@resiliencejs/admission'
import type { WaitOptions } from '@resiliencejs/sync'
import type { MonotonicInstant } from '@resiliencejs/time'

export interface Ride {
  readonly passenger: string
  /** When the passenger gives up, on the clock of the dispatcher. */
  readonly needed?: MonotonicInstant | undefined
}

export interface RideDispatcherOptions {
  readonly maxRides: number
  /** Receives each ride that no driver took in time. */
  readonly apologize: (ride: Ride) => void | Promise<void>
  /** Tests can control the time. */
  readonly time?: QueueOptions<Ride>['time']
}

/** Offers rides to drivers, but never one that the passenger has given up on. */
export class RideDispatcher {
  readonly #rides: Queue<Ride>

  constructor({ maxRides, apologize, time }: RideDispatcherOptions) {
    this.#rides = new Queue<Ride>({
      capacity: { count: maxRides },
      onDiscard: (ride, reason) => (reason === 'expired' ? apologize(ride) : undefined),
      time,
    })
  }

  /**
   * Waits up to two seconds for a place. Returns false if there was none, and the passenger can
   * try elsewhere. A ride that has a place is offered for five minutes, or until it is needed.
   */
  async request(ride: Ride, options?: WaitOptions): Promise<boolean> {
    try {
      await this.#rides.enqueue(ride, {
        ...options,
        maxWait: '2s',
        item: { lifetime: '5m', deadline: ride.needed },
      })
      return true
    } catch (error) {
      if (WaitExpiredError.is(error)) return false
      throw error
    }
  }

  /** Gives a driver the next ride, or undefined if none comes up within a minute. */
  async next(options?: WaitOptions): Promise<Ride | undefined> {
    try {
      const { value } = await this.#rides.dequeue({ ...options, maxWait: '1m' })
      return value
    } catch (error) {
      if (WaitExpiredError.is(error)) return undefined
      throw error
    }
  }
}
```

The [tested example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/expiration-example.ts)
runs on every supported host.

| Limit                       | Applies to                                                        | Counted from                         | Afterwards                                           |
| --------------------------- | ----------------------------------------------------------------- | ------------------------------------ | ---------------------------------------------------- |
| `maxWait`                   | One `enqueue()` or `dequeue()`, or each turn of an `items()` loop | The call                             | The call rejects with a `WaitExpiredError`           |
| The deadline of the `scope` | The same                                                          | It is absolute                       | The call rejects with a `DeadlineExceededError`      |
| `item.lifetime`             | A value in the queue                                              | When the queue accepts it            | `onDiscard` receives it, with the reason `'expired'` |
| `item.deadline`             | The same                                                          | It is an absolute `MonotonicInstant` | The same                                             |

Durations are text such as `'2s'` or a `Duration`. The earliest limit applies.

For a wait:

- With a `maxWait` of zero, a call succeeds only if it can do so at once. It never counts as a waiting caller, so it is
  not refused with a `WaiterLimitError`.
- If `enqueue()` rejects, the producer keeps the value.
- If `maxWait` and the deadline of the scope are equally early, the deadline ends the wait. One that has passed already
  rules out even an immediate success.
- To share one absolute limit between several calls, give them the same `scope`. Its deadline has to use the clock of
  the queue if a call also has a `maxWait`, or the wait fails with a `RangeError`.

For a value:

- Limits are set with `enqueue()` or `tryEnqueue()`. They do not end the wait of a producer, and the lifetime starts only once
  that is over.
- The queue removes an expired value even if nobody uses it, and lets a waiting producer use the space. Timers can be
  late, but no consumer receives a value after it has expired, and no new call is kept out by one. Producers that
  already wait get the space from the timer, or from the next call that needs space or would receive an expired value.
- A value that has expired before the queue could accept it is discarded at once. It evicts nothing, and both calls
  report `{ kind: 'discarded' }`.
- Once `close()` was called, values still expire. If the last one does, the remaining waits end as if it had been delivered.
- A [scheduler](#scheduling-by-your-own-rules) does not see expired values. It is asked again when one that it holds
  back expires.
- `item` is invalid [without a buffer](#handing-values-over-directly), where values never stay. Use `maxWait` there.
- `snapshot()` reads no clock, so it can count a value for as long as the timer is late.

Limits go by `time`, which then needs `schedule` as well as `monotonicNow`. If it fails during a call, that call does
too, and the queue keeps its values. If it fails to tell whether a value for a waiting consumer has expired, that
consumer's `dequeue()` rejects with the error. If it fails on a timer, `onEvent` receives `expiration.failed`. The
values then stay until a call needs their space or would receive one, or another value that can expire starts a timer.
The timer keeps a Node.js process running as long as a value can expire. The time source cannot use the queue while it is asked.

### Pausing a source

Waiting in `enqueue()` slows down a producer that already has a value. To stop a source before it reads or sends
more, set `watermarks`, or wait with `whenReady()` until the queue has space.

```ts
import { Queue } from '@resiliencejs/admission'
import type { WaitOptions } from '@resiliencejs/sync'

/** A connection that can keep sending for a moment after it was asked to pause. */
export interface Connection {
  pause(): void
  resume(): void
}

/** Holds log lines until they are written, and slows down whoever supplies them. */
export class LogBuffer {
  readonly #lines: Queue<string>

  constructor(connection: Connection) {
    this.#lines = new Queue<string>({
      capacity: { count: 1_000 },
      // The space above the high mark is for lines that were already on their way.
      watermarks: { count: { high: 800, low: 200 } },
      onEvent: ({ type }) => {
        if (type === 'intake.paused') connection.pause()
        if (type === 'intake.resumed') connection.resume()
      },
    })
  }

  /** Takes a line from the connection. Returns false if it did not pause in time and the line is lost. */
  receive(line: string): boolean {
    return this.#lines.tryEnqueue(line).kind === 'accepted'
  }

  /** Copies an archive, and reads each batch only once there is a need for it. */
  async copy(
    readBatch: () => Promise<readonly string[] | undefined>,
    options?: WaitOptions,
  ): Promise<void> {
    for (;;) {
      await this.#lines.whenReady(options)
      const batch = await readBatch()
      if (batch === undefined) return
      // The connection can have used the space meanwhile, so each line still waits for its own.
      for (const line of batch) await this.#lines.enqueue(line, options)
    }
  }

  /** Writes lines until the buffer is closed and empty. */
  async write(save: (line: string) => Promise<void>, options?: WaitOptions): Promise<void> {
    for await (const line of this.#lines.items(options)) await save(line)
  }

  /** Refuses new lines and ends every copy. */
  close(): void {
    this.#lines.close()
  }
}
```

The [tested example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/backpressure-example.ts)
runs on every supported host.

Intake pauses once the queue holds as much as a `high` mark, and resumes once it holds no more than the `low` one. In
between it stays as it was, so a source is not stopped and started for every value.

- Set marks for the `count`, the `weight` or both. With both, intake pauses as soon as either is high and resumes
  once both are low.
- The marks refuse nothing. Only the `capacity` does, and a `high` mark that it keeps out of reach is refused
  with a `RangeError`. Every value weighs at least 1, so `capacity.weight` also limits the count. Leave space above it for
  values that are on their way when the source pauses. Marks also work without a capacity.
- `onEvent` receives `intake.paused` and `intake.resumed`, and `snapshot().intakePaused` tells which applies now.
- An observer that enqueues values itself has to check `snapshot().intakePaused` before each of them, because it
  hears of a pause only after it returns.

`whenReady()` fulfills once intake is not paused and there is space for a value, without evicting any.

- **It reserves nothing.** Everyone whose value would fit is told at once, and another producer can use the space
  before the caller resumes. Keep the value until `enqueue()` or `tryEnqueue()` has accepted it.
- Pass the `weight` of the next value if it is known. It counts as 1 otherwise. One that could never fit is refused with a
  `RangeError`, and any weight with a `TypeError` if the queue has no `weight` function.
- Producers that already wait in `enqueue()` come first, so the queue is not ready while there are any.
- It accepts a `signal`, a `scope` and a `maxWait`. That of the `enqueue()` that follows starts anew. To limit both
  together, give them the same `scope` with a deadline.
- It rejects with a `ClosedError` once the queue is closed, and with the error of a [scheduler](#scheduling-by-your-own-rules)
  that failed. There is no `intake.resumed` after either, because the queue refuses every value.
- `waiters.producers` does not limit these waits, because they hold no value that the queue could count.
  `snapshot().waitingForReadiness` tells how many there are.
- [Without a buffer](#handing-values-over-directly), the queue is ready while a consumer waits. `watermarks` are
  invalid there. A consumer whose time is up still counts until its timer fires.

### Combining features

All of these options work together. This backlog shares deliveries between tenants, ages priorities within each tenant,
evicts several values at once, drops values that are out of date and asks its sources to hold back.

```ts
import { Queue, type DiscardReason, type QueueOptions } from '@resiliencejs/admission'
import type { WaitOptions } from '@resiliencejs/sync'

export interface Upload {
  readonly tenant: string
  readonly name: string
  readonly megabytes: number
  /** Whether a person waits for it. The rest are backups, which their tenant can send again. */
  readonly interactive: boolean
}

export interface ScanBacklogOptions {
  readonly maxUploads: number
  readonly maxMegabytes: number
  /** Receives each upload that was accepted but will not be scanned. */
  readonly skip: (upload: Upload, reason: DiscardReason) => void | Promise<void>
  /** Asks all tenants to hold back, or to go on. */
  readonly onPressure: (isHigh: boolean) => void
  /** Tests can control the time. */
  readonly time?: QueueOptions<Upload>['time']
}

/** Holds uploads until they are scanned, and keeps tenants out of each other's way. */
export class ScanBacklog {
  readonly #uploads: Queue<Upload>

  constructor({ maxUploads, maxMegabytes, skip, onPressure, time }: ScanBacklogOptions) {
    this.#uploads = new Queue<Upload>({
      capacity: { count: maxUploads, weight: maxMegabytes },
      weight: ({ megabytes }) => megabytes,
      order: {
        fairBy: ({ tenant }) => tenant,
        // A turn is worth 100 megabytes.
        share: () => 100,
        // Among the uploads of one tenant, a backup catches up with new interactive ones in a minute.
        priority: ({ interactive }) => (interactive ? 1 : 0),
        ageByOneEvery: '1m',
      },
      // An interactive upload replaces as many backups of its own tenant as it takes, or waits.
      overflow({ incoming, buffered }) {
        const { tenant, interactive } = incoming.value
        if (!interactive) return { kind: 'wait' }
        let megabytes = buffered.reduce((total, { weight }) => total + weight, incoming.weight)
        let count = buffered.length + 1
        const entries = buffered.filter(({ value, weight }) => {
          if (count <= maxUploads && megabytes <= maxMegabytes) return false
          if (value.interactive || value.tenant !== tenant) return false
          count--
          megabytes -= weight
          return true
        })
        const fits = count <= maxUploads && megabytes <= maxMegabytes
        return fits && entries.length > 0 ? { kind: 'evict', entries } : { kind: 'wait' }
      },
      watermarks: {
        weight: { high: Math.ceil(maxMegabytes * 0.8), low: Math.floor(maxMegabytes * 0.4) },
      },
      onDiscard: skip,
      onEvent: ({ type }) => {
        if (type === 'intake.paused' || type === 'intake.resumed') {
          onPressure(type === 'intake.paused')
        }
      },
      time,
    })
  }

  /** Resolves once the backlog is responsible for the upload. If it rejects, the caller still is. */
  async submit(upload: Upload, options?: WaitOptions): Promise<void> {
    // Nobody needs the result of an interactive upload after five minutes.
    const item = upload.interactive ? { lifetime: '5m' } : undefined
    await this.#uploads.enqueue(upload, { ...options, item })
  }

  /** Scans uploads until the backlog is closed and empty. Interrupting it skips none of the others. */
  async work(scan: (upload: Upload) => Promise<void>, options?: WaitOptions): Promise<void> {
    for await (const upload of this.#uploads.items(options)) await scan(upload)
  }

  /** Refuses new uploads, including those that wait for space. */
  close(): void {
    this.#uploads.close()
  }
}
```

The [tested example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/composed-queue-example.ts)
runs on every supported host.

- Nothing goes by expired values. Schedulers and overflow functions never see one, even if its timer is late, and no
  value is evicted to make room that expired ones would leave.
- A value that expires while a scheduler selects it is not delivered. The queue asks again.
- Watermarks go by what the queue holds, however values leave. An eviction or expiration can resume intake just as a
  delivery can.
- An overflow function sees the values of every group. Its evictions do not count towards the share of any.
- A producer that is interrupted keeps its value, and those behind it can use the space. Neither the values in the queue
  nor the turns of their groups change.

### Iterating

`for await (const value of queue)` dequeues a value for each turn. Use `queue.items(options)` for a
loop that a signal or scope can interrupt.

- The loop ends once the queue is closed and has no values left.
- It throws the original reason if a wait is interrupted, and a `ClosedError` if the queue is disposed,
  so discarded values are not mistaken for finished work.
- Each loop is one consumer. Leaving or interrupting it affects neither the queue nor other consumers.
  The loop owns the value of the turn it leaves.
- Calling `return()` on an iterator yourself ends its pending `next()` calls as `done`. They take no
  value.

### Closing and disposing

|                   | `close()`                                       | `dispose()` or the end of a `using` block |
| ----------------- | ----------------------------------------------- | ----------------------------------------- |
| New values        | Refused with a `ClosedError`                    | Refused with a `ClosedError`              |
| Waiting producers | Rejected with a `ClosedError`                   | Rejected with a `ClosedError`             |
| Buffered values   | Still delivered                                 | Passed to `onDiscard`                     |
| `dequeue()`       | Rejects with a `ClosedError` once none are left | Rejects with a `ClosedError`              |
| `for await`       | Ends once none are left                         | Throws a `ClosedError`                    |

`tryEnqueue()` throws the error and `enqueue()` rejects with it. The producer then keeps the value, which
is never passed to `onDiscard`.
Repeated calls have no effect. You can dispose a closed queue to stop waiting for its consumers, which
does nothing if no values are left.

`onDiscard(value, reason)` receives each discarded value once, oldest first or in the order they expired, and owns it from then on.
The reason is `'disposed'`, `'overflow'` if the queue [was full](#choosing-what-overflows), or `'expired'` if the value
[ran out of time](#limiting-time), which can also be found on disposal. On disposal, the
handler runs after the queue has let go of every value and ended every wait. After an overflow, it runs once the
incoming value has taken its place. `dispose()` does not wait for a promise that it returns. If the handler throws or its promise
rejects, `onEvent` receives a `discard.failed` event with the `error`, and the other values are still
passed on. Without `onEvent`, the failure is ignored. Without `onDiscard`, the values are dropped.

### Interrupting a caller

`enqueue()` and `dequeue()` accept `WaitOptions` and follow the
[rules shared by all waits](https://github.com/jtmthf/resilience/blob/main/packages/sync/README.md#interrupting-a-wait).

- A producer owns its value until the queue accepts it. If `enqueue()` rejects, the producer still does.
- An interrupted producer gives up its place. If its value was heavy, those behind it can now fit.
- Whichever comes first ends a wait, an interruption or closing the queue. A deadline comes first if it had
  passed when the queue closed, even if its timer is late. So does whatever its listeners interrupt.
- An interrupted `dequeue()` takes nothing. The value goes to the next consumer or stays in the queue,
  even if a deadline has passed whose timer is late.
- A consumer owns the value once its promise fulfills. Interrupting it afterwards, even before it
  resumes, does not return the value. Finish with the value or enqueue it again, which puts it last.

### Observing a queue

`snapshot()` returns the state at that moment: how many values are `buffered`, their `bufferedWeight`, how
many `waitingProducers` and `waitingConsumers` there are, how many `activeGroups` have values if the queue
[shares between groups](#sharing-between-groups), whether the queue is `closed` and whether its
[scheduler](#scheduling-by-your-own-rules) has `failed`. `waitingForReadiness` and `intakePaused` tell about
[producers that wait for space without a value](#pausing-a-source). Read `queue.closed` for closure alone.

Pass `onEvent` to follow each transition. Without it, the queue creates no events.

```ts
const queue = new Queue<Mail>({
  onEvent: ({ type, buffered }) => console.log(type, buffered),
})
```

| Event                   | When                                                                                                                          |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `item.enqueued`         | The queue, or a consumer directly, accepted a value                                                                           |
| `item.dequeued`         | A consumer received a value. If it was the last of a closed queue, the other waits have ended                                 |
| `item.discarded`        | Disposal or an overflow gave up a value, before `onDiscard` receives it                                                       |
| `item.expired`          | A value ran out of time, before `onDiscard` receives it. Sent instead of `item.discarded`                                     |
| `producer.waiting`      | An `enqueue()` found no space or consumer and started to wait                                                                 |
| `producer.interrupted`  | An interruption or a failing clock ended the wait of a producer                                                               |
| `producer.expired`      | `maxWait` ended the wait of a producer, or was zero when it would have had to wait                                            |
| `producer.closed`       | Closure or disposal ended the wait of a producer                                                                              |
| `producer.failed`       | The order, scheduler or time source failed for a waiting producer, whose `enqueue()` rejects with the error                   |
| `producer.refused`      | An `enqueue()` was refused, because the overflow strategy rejected it or too many producers already waited                    |
| `consumer.waiting`      | A `dequeue()` or iterator found no value and started to wait                                                                  |
| `consumer.interrupted`  | An interruption, a failing clock or leaving an iterator ended a wait                                                          |
| `consumer.expired`      | `maxWait` ended the wait of a consumer, or was zero when it would have had to wait                                            |
| `consumer.closed`       | Closure or disposal ended a wait                                                                                              |
| `consumer.refused`      | A consumer would have waited, but too many already did                                                                        |
| `consumer.failed`       | The scheduler failed for good or the time source for a value that can expire, which ended a wait                              |
| `readiness.waiting`     | A `whenReady()` found the queue not ready and started to wait                                                                 |
| `readiness.reached`     | A `whenReady()` that waited was told that the queue is ready                                                                  |
| `readiness.interrupted` | An interruption or a failing clock ended such a wait                                                                          |
| `readiness.expired`     | `maxWait` ended such a wait, or was zero when the queue was not ready                                                         |
| `readiness.closed`      | Closure or disposal ended such a wait                                                                                         |
| `readiness.failed`      | The scheduler failed for good, which ended such a wait                                                                        |
| `intake.paused`         | The queue reached a high mark of its `watermarks`                                                                             |
| `intake.resumed`        | The queue is down to every low mark again                                                                                     |
| `scheduler.failed`      | `order.schedule` failed with `error` when no call could be told, and ended every wait                                         |
| `queue.closed`          | `close()` took effect and ended the waits that no value can reach. Not sent if a deadline's listener disposed the queue first |
| `queue.disposed`        | `dispose()` took effect, whether or not the queue was closed                                                                  |
| `expiration.failed`     | The time source failed with `error` when it was time to remove expired values                                                 |
| `discard.failed`        | `onDiscard` threw or rejected with `error`                                                                                    |

Each event carries the state that the transition left, but not the value. A value for a waiting
consumer is reported as enqueued and then dequeued. That of a waiting producer is reported as enqueued
once the queue accepts it. An eviction reports the new value first and then each discarded one, all with the
state after the change. A queue without a buffer reports both at once, with nothing buffered. The observer runs synchronously and can use the
queue. Events that it causes arrive after it returns. Whatever it throws or rejects with is ignored.

## Admission gates

A `Gate` decides whether work can start now, has to wait or is refused. Use one to keep a service within its
memory or the limits of a dependency when requests arrive faster than it can serve them. Each request names its
weight, and the work that runs never weighs more than `concurrency` together.

```ts
import { Gate, type AdmissionOptions } from '@resiliencejs/admission'
import type { WaitOptions } from '@resiliencejs/sync'

export interface ImageRequest {
  readonly megapixels: number
  readonly resize: () => Promise<Uint8Array>
}

export interface ResizeResponse {
  readonly status: 200 | 413 | 503
  readonly image?: Uint8Array
}

export interface ResizerOptions {
  /** How many megapixels fit in memory at once. */
  readonly megapixels: number
  /** How many requests can wait for their turn. */
  readonly maxWaiting: number
}

/** Resizes images for an HTTP server without running out of memory, however many requests arrive. */
export class ImageResizer {
  readonly #memory: Gate

  constructor({ megapixels, maxWaiting }: ResizerOptions) {
    this.#memory = new Gate({ concurrency: megapixels, maxWaiting: { count: maxWaiting } })
  }

  /** Rejects if the client disconnects while it waits, or if `resize` fails. */
  async handle(
    { megapixels, resize }: ImageRequest,
    options?: WaitOptions,
  ): Promise<ResizeResponse> {
    const request: AdmissionOptions = { ...options, weight: megapixels, maxWait: '2s' }
    const result = await this.#memory.acquire(request)
    if (result.kind === 'rejected') {
      // An image that can never fit is the client's problem. Everything else can work later.
      return { status: result.reason.kind === 'weight-exceeded' ? 413 : 503 }
    }
    try {
      return { status: 200, image: await resize() }
    } finally {
      result.permit.release()
    }
  }

  /** Refuses waiting and new requests. Images that are being resized finish. */
  close(): void {
    this.#memory.close()
  }
}
```

The [tested example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/gate-example.ts)
runs on every supported host.

- `acquire()` waits for its turn and `tryAcquire()` answers at once. Both return `{ kind: 'admitted', permit }` or
  `{ kind: 'rejected', reason }`, so a refusal is a result to handle, not an error to catch.
- You own the permit. Release it in `finally`, or declare it with `using`, once the work has really stopped. A timeout can give its
  caller an answer while the work continues, and a handler that returns a stream has to hold the permit until the stream ends.
- Requests are admitted in arrival order. A light one waits behind a heavy one that arrived earlier, and `tryAcquire()`
  cannot pass anyone who waits.
- Every request weighs 1 unless you pass `weight`.
- `close()` refuses waiting and later requests. Permits that were given out stay valid. To learn when they have been
  released, use a [DrainController](#draining).

Use a [`Semaphore`](https://github.com/jtmthf/resilience/blob/main/packages/sync/README.md#semaphores) for a plain limit
where everyone can wait. A gate also bounds how much waits and tells you why it refused.

### Limiting what waits

| Option              | Limit                                                                                      |
| ------------------- | ------------------------------------------------------------------------------------------ |
| `concurrency`       | The weight admitted at once. Required                                                      |
| `maxWaiting.count`  | Requests that wait. Unlimited by default                                                   |
| `maxWaiting.weight` | What those requests weigh together. Unlimited by default                                   |
| `maxWait`           | How long one `acquire()` waits, such as `'2s'`. Counted from the call. No limit by default |

Each waiting request holds on to memory, so set `maxWaiting` on a service that strangers can call. With a limit of
zero nobody waits, and `acquire()` refuses whatever does not fit. The limits apply only to requests that have to
wait. One that fits is admitted even if it weighs more than `maxWaiting.weight`.

### Why a request was refused

| `reason.kind`       | Meaning                                                                                     |
| ------------------- | ------------------------------------------------------------------------------------------- |
| `'capacity'`        | It does not fit now or others are ahead, and it does not wait                               |
| `'queue-full'`      | It would have to wait, but too much does already. `reason.limit` is `'count'` or `'weight'` |
| `'weight-exceeded'` | It weighs more than `concurrency`, so it can never fit                                      |
| `'wait-expired'`    | It waited for its `maxWait`, or that is zero and it did not fit                             |
| `'closed'`          | The gate is closed                                                                          |

`acquire()` rejects only if the caller is interrupted or an option is invalid. Its `signal` and `scope` follow the
[rules shared by all waits](https://github.com/jtmthf/resilience/blob/main/packages/sync/README.md#interrupting-a-wait),
so you get your own reason back and can tell leaving from being refused.

If several apply at once, the first of these decides: an invalid option, an interruption, `closed`,
`weight-exceeded`, and only then whether the request fits or can wait. An interruption therefore wins even if there is room.

An interruption, `maxWait` or `close()` ends a request at any time until its promise fulfills, and its capacity
goes to the next one. From then on you own the permit, even if an interruption follows before your code resumes.

### Observing a gate

`snapshot()` returns the `concurrency`, how much of it is `available`, the number and weight of `active` permits
(`activeWeight`) and of `waiting` requests (`waitingWeight`), and whether the gate is `closed`. A request counts as
active from the moment its capacity is reserved, just before its promise fulfills.

Pass `onEvent` to follow each decision. Without it, the gate creates no events.

| Event                 | When                                                                 |
| --------------------- | -------------------------------------------------------------------- |
| `request.admitted`    | A caller received a permit                                           |
| `request.waiting`     | A request started to wait                                            |
| `request.rejected`    | A request was refused, at once or after a wait. Carries the `reason` |
| `request.interrupted` | An interruption or a failing clock ended a wait                      |
| `permit.released`     | An owner released its permit                                         |
| `gate.closed`         | `close()` took effect. The requests that it refused follow           |

Each event carries the snapshot that the transition left. The observer runs synchronously and can use the gate.
Events that it causes arrive after it returns. Whatever it throws or rejects with is ignored.

## Draining

Use a `DrainController` to stop taking on work, learn when the work that is left has finished, and then resume
or close for good. Each worker, job or connection registers as it starts and releases its registration once it has
cleaned up, so you need not know in advance how many there are.

```ts
import { DrainController } from '@resiliencejs/admission'
import type { WaitOptions } from '@resiliencejs/sync'

/** Runs background jobs, and can hold new ones back while a database is migrated or the process stops. */
export class JobRunner {
  readonly #jobs = new DrainController()

  /** How many jobs have yet to finish and clean up. */
  get running(): number {
    return this.#jobs.snapshot().participants
  }

  /** Returns false, without starting the job, while jobs are paused or once the runner has stopped. */
  async run(job: () => Promise<void>): Promise<boolean> {
    const result = this.#jobs.tryRegister()
    if (result.kind !== 'registered') return false
    try {
      await job()
      return true
    } finally {
      result.registration.release()
    }
  }

  /**
   * Refuses new jobs and waits for the running ones. Returns whether they have all finished, which is
   * false if somebody resumes first. If the wait is interrupted, jobs stay paused.
   */
  async pause(options?: WaitOptions): Promise<boolean> {
    const { kind } = await this.#jobs.drain(options)
    return kind === 'drained'
  }

  /** Accepts jobs again. Returns false if the runner has stopped. */
  resume(): boolean {
    return this.#jobs.resume()
  }

  /** Refuses new jobs for good and waits for the running ones. */
  async stop(options?: WaitOptions): Promise<void> {
    this.#jobs.close()
    await this.#jobs.drain(options)
  }
}
```

The [tested example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/drain-example.ts)
runs on every supported host.

- `tryRegister()` returns `{ kind: 'registered', registration }`, `{ kind: 'draining' }` or `{ kind: 'closed' }`. A
  drain that has finished refuses participants as `draining` until you resume.
- `registration.release()` counts once, however often it is called. Call it in `finally`, or declare the registration
  with `using`. A participant that never releases keeps the drain from finishing.
- Release after the work has really stopped. A timeout can give its caller an answer while the work continues.
- The controller only counts. Ask workers to stop yourself, for example by aborting a signal that they share.
- A participant that waits for the drain before it releases waits for itself.

### Resuming and closing

|                       | `drain()`                                | `resume()`                                 | `close()`                               |
| --------------------- | ---------------------------------------- | ------------------------------------------ | --------------------------------------- |
| New participants      | Refused as `draining`                    | Accepted                                   | Refused as `closed`                     |
| Existing participants | Finish                                   | Continue, and count towards the next drain | Finish                                  |
| A drain in progress   | Is joined                                | Ends as `{ kind: 'resumed' }`              | Continues, and can no longer be resumed |
| A finished drain      | Is reported again                        | Keeps its result                           | Keeps its result                        |
| Once closed           | Waits for the participants that are left | Changes nothing and returns `false`        | Changes nothing                         |

`drain()` fulfills with `{ kind: 'drained', cycle }` once nobody is left, or with `{ kind: 'resumed', cycle }` if
`resume()` came first. Check `kind` before you start maintenance. `cycle` numbers the drains from 1. Everyone who calls
`drain()` before the controller is resumed shares one cycle and receives its result, whatever happens in later ones.

Nobody can register between the last release and the result, so a drain that reports `drained` had no
participants. They are accepted again as soon as anyone resumes. If several parts of an application pause the same
controller, agree on who resumes it.

`resume()` returns whether participants are accepted now. That is `false` if the controller is closed, or if an abort
listener or `onEvent` closes or drains it while `resume()` runs.

To shut down, call `close()` and then wait for `drain()`. Closing an open controller begins its last drain. A
[`Shutdown`](#shutting-down) coordinates that with the rest of the application.

`drain()` accepts `WaitOptions` and follows the
[rules shared by all waits](https://github.com/jtmthf/resilience/blob/main/packages/sync/README.md#interrupting-a-wait).
They limit only that wait. The drain begins even if the caller was already interrupted, and interrupting it
releases no participant and accepts no new ones. Call `resume()` to give up on the drain itself.

### Observing a drain

`snapshot()` returns the number of `participants`, the number of the latest `cycle`, zero before the first, and the
`state`:

| State      | New participants | Participants left | Can be resumed |
| ---------- | ---------------- | ----------------- | -------------- |
| `open`     | Accepted         | Any number        |                |
| `draining` | Refused          | Some              | Yes            |
| `drained`  | Refused          | None              | Yes            |
| `closing`  | Refused          | Some              | No             |
| `closed`   | Refused          | None              | No             |

Pass `onEvent` to follow each transition. Without it, the controller creates no events.

| Event                    | When                                                         |
| ------------------------ | ------------------------------------------------------------ |
| `participant.registered` | `tryRegister()` accepted a participant                       |
| `participant.released`   | A registration was released                                  |
| `drain.started`          | `drain()`, or `close()` on an open controller, began a cycle |
| `drain.completed`        | A cycle ended because no participants are left               |
| `controller.resumed`     | `resume()` took effect. An unfinished cycle ended as resumed |
| `controller.closed`      | `close()` took effect                                        |

Each event carries the snapshot that the transition left. Transitions that happen at once, such as the last release
and the end of the drain, share one. The observer runs synchronously and can use the controller. By then, every
wait that the transition ended has its result. Events that it causes arrive after it returns. Whatever it throws or rejects with is
ignored.

## Shutting down

Use a `Shutdown` to stop an application in order and within the time that its host allows. Requests and jobs finish
first, and the database they use closes last.

```ts
import { Shutdown } from '@resiliencejs/admission'
// Your application's own objects, whose close() and stop() return promises.
import { cache, database, jobs, server } from './service.js'

const shutdown = new Shutdown({
  grace: '20s',
  cancellationWait: '5s',
  stages: [
    { server: { stop: () => server.close(), cancel: () => server.disconnectAll() } },
    { jobs: { stop: () => jobs.stop(), cancel: () => jobs.cancel() } },
    { database: () => database.close(), cache: () => cache.close() },
  ],
})

process.once('SIGTERM', async () => {
  const report = await shutdown.run()
  if (report.kind === 'incomplete') console.error('Still running:', report.stopping)
  for (const { component, error } of report.failures) console.error(component, error)
  process.exit(report.kind === 'complete' && report.failures.length === 0 ? 0 : 1)
})
```

The [tested example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/shutdown-example.ts) runs on
every supported host and builds the `jobs` component from a [`DrainController`](#draining). Host signals and the end
of the process are up to your application. Choose budgets that together are shorter than the time your host waits
before it kills the process, which is 30 seconds in Kubernetes by default.

### Stages and components

The components of a stage stop at the same time. The next stage begins once all of them have finished, even if some
failed. Put whatever a component uses in a later stage than the component itself.

| Member   | Meaning                                                                                                                                   |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `stop`   | Refuses new work, finishes what is left and releases what the component owns. A plain function in place of the object is the same as this |
| `cancel` | Optional. Asks what is left to end early. Called once, if `stop` has not finished within the grace period                                 |

- Return a promise from `stop` that settles once nothing of the component is running any more. Also if it rejects,
  the component counts as finished, and the next stage closes what it used.
- `cancel` only asks. The component has finished once `stop` has, and `cancel` too if it returns a promise.
- The `close()` of a Node.js HTTP server does not return a promise, so the compiler refuses it here. Use
  `() => httpServer[Symbol.asyncDispose]()`, or wrap its callback in a promise.
- Each stage is a plain object. A component whose value is `undefined` is left out. Names have to be unique across all stages.
- A component must not wait for `quiescence` before it finishes, because that waits for the component. Waiting for
  `run()` holds the shutdown up until both budgets are over.

### Budgets and the report

| Option             | Meaning                                                                              |
| ------------------ | ------------------------------------------------------------------------------------ |
| `grace`            | How long components can take to finish what they are doing, over all stages together |
| `cancellationWait` | How long to wait for them after that, counted from when they were asked to cancel    |
| `time`             | Measures both, for example a virtual clock in a test. The host's time by default     |

After the grace period, components of later stages are asked to cancel as soon as they have been asked to stop.

`run()` begins the shutdown, or joins it, and fulfills with its report:

| Report                                                | When                                                                                                                                     |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `{ kind: 'complete', failures }`                      | Every component has stopped within the budgets                                                                                           |
| `{ kind: 'incomplete', stopping, waiting, failures }` | Both budgets are over. `stopping` names the components that are still running, and `waiting` those of later stages, which are still open |

Each failure has the name of the `component`, the `error`, and whether it came `during` its `stop` or `cancel`. Failures
do not make `run()` reject.

An incomplete report does not end the shutdown. If the process lives on, later stages still begin once the earlier ones
have finished, and never before. The report stays as it is. Wait for `quiescence` to learn when every component has
stopped. It fulfills with a complete report that also has the failures that came later.

Everyone who calls `run()` receives the same report. It accepts `WaitOptions` and follows the
[rules shared by all waits](https://github.com/jtmthf/resilience/blob/main/packages/sync/README.md#interrupting-a-wait).
They limit only that wait. The shutdown begins even if the caller was already interrupted, and nothing takes it back.

If the time source cannot start the grace period, `run()` rejects with its error before anything stops, and you can call
it again. If it fails later, callers receive the report right after components were asked to cancel, and `onEvent`
receives `timer.failed`.

### Stopping at the end of a block

With `await using`, the shutdown runs when the block ends. The block then throws a `ShutdownError` with the `report`
unless every component stopped in time and without failing. It throws the error of the time source instead if that
cannot start the grace period, and then nothing has stopped.

```ts
import { Shutdown } from '@resiliencejs/admission'
import { database, worker } from './service.js'

await using shutdown = new Shutdown({
  grace: '2s',
  cancellationWait: '1s',
  stages: [{ worker: () => worker.stop() }, { database: () => database.close() }],
})
```

### Observing a shutdown

`snapshot()` returns the names of the components that are `stopping` and `waiting`, the `failures` so far, and the
`state`:

| State        | Meaning                                                              |
| ------------ | -------------------------------------------------------------------- |
| `ready`      | `run()` has yet to be called                                         |
| `stopping`   | Components can finish what they are doing                            |
| `cancelling` | The grace period is over, and components were asked to cancel        |
| `incomplete` | Callers have an incomplete report, and components are still stopping |
| `complete`   | Every component has stopped                                          |

Pass `onEvent` to follow each transition. Without it, the shutdown creates no events.

| Event                 | When                                                         | Carries                        |
| --------------------- | ------------------------------------------------------------ | ------------------------------ |
| `shutdown.started`    | The first `run()`                                            |                                |
| `component.stopping`  | A component was asked to stop                                | `component`                    |
| `component.failed`    | Its `stop` or `cancel` failed, which can be after the report | `component`, `during`, `error` |
| `component.stopped`   | It has finished, whether or not it failed                    | `component`                    |
| `shutdown.cancelling` | The grace period is over                                     |                                |
| `shutdown.incomplete` | Both budgets are over                                        | `report`                       |
| `shutdown.completed`  | Every component has stopped                                  | `report`                       |
| `timer.failed`        | The time source could not measure the time to cancel         | `error`                        |

The observer runs synchronously, after the change is complete. Whatever it throws or rejects with is ignored.
