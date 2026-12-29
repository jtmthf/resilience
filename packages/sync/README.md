# @resiliencejs/sync

Coordinate asynchronous work without adopting execution policies. Synchronization primitives
share ownership, interruption and cleanup rules across every supported host.

Install with `npm install @resiliencejs/sync` and use ESM imports.

## Deferred promises

`Deferred<T>` keeps a native promise separate from the authority to settle it. Consumers
receive only `deferred.promise`; the producer keeps `resolve` and `reject`.

```ts
import { Deferred } from '@resiliencejs/sync'

export interface Reply {
  readonly text: string
}

export interface Channel {
  readonly send: (message: string, onReply: (reply: Reply | Error) => void) => void
}

/**
 * Sends one request over a channel that may deliver more than one reply. The
 * first reply commits the promise; later replies are ignored.
 */
export function request(channel: Channel, message: string): Promise<string> {
  const reply = new Deferred<string>()
  channel.send(message, (outcome) => {
    if (outcome instanceof Error) reply.reject(outcome)
    else reply.resolve(outcome.text)
  })
  return reply.promise
}
```

The [tested example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/deferred-example.ts)
runs on every supported host.

- `resolved` is read-only. It becomes true when the first `resolve` or `reject` commits.
- The first `resolve` or `reject` returns true. Later calls return false and change nothing.
- Resolving with a pending promise commits immediately, even if that promise later rejects.
  The adopted promise's rejection reason becomes this promise's reason.
- The Deferred is not thenable. Await `deferred.promise`, never the Deferred itself.
- There is no cancellation, timer, disposal, retry or caching behavior.
- Rejection reporting stays with the host. If nothing awaits `deferred.promise`, attach a
  rejection handler as you would to any native promise.

## Asynchronous signals

`AsyncSignal` remembers that something is ready. `set()` wakes every waiter and lets later
waits through until `reset()`, so callers that arrive late proceed without polling.

```ts
import { AsyncSignal, type WaitOptions } from '@resiliencejs/sync'

/** Holds requests while a connection is down and lets them all through once it is up. */
export class Connection {
  readonly #online = new AsyncSignal()

  connected(): void {
    this.#online.set()
  }

  disconnected(): void {
    this.#online.reset()
  }

  /** Rejects requests that are still waiting, and any made later. */
  close(): void {
    this.#online.close()
  }

  async request<Result>(send: () => Promise<Result>, options?: WaitOptions): Promise<Result> {
    await this.#online.wait(options)
    return send()
  }
}
```

The [tested example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/async-signal-example.ts)
runs on every supported host.

- Repeated sets coalesce. One `reset()` clears them all.
- A waiter that `set()` woke still proceeds if `reset()` follows immediately. By the time it
  resumes, the state it waited for can have changed again.
- `close()` permanently rejects pending and future waits with a `ClosedError`, even if the
  signal was set. Later calls to any method except `wait()` have no effect.
- Declare the signal with `using` to close it at the end of a block. Disposal is repeatable.

A signal is not a queue or a lock. It never counts how often it was set.

### Waking one waiter at a time

With `autoReset`, each indication lets one wait through. `set()` wakes the caller that has waited
longest. If nobody is waiting, the signal stays set until the next wait consumes it.

```ts
import { AsyncSignal, type WaitOptions } from '@resiliencejs/sync'

/** Collects records for workers that each take everything added so far. */
export class Outbox {
  #records: string[] = []
  readonly #added = new AsyncSignal({ autoReset: true })

  add(record: string): void {
    this.#records.push(record)
    this.#added.set()
  }

  /** Lets workers take the records that are left, then rejects them. */
  close(): void {
    this.#added.close()
  }

  async takeBatch(options?: WaitOptions): Promise<readonly string[]> {
    // Another worker can empty the outbox before this one resumes, so check again.
    while (this.#records.length === 0) await this.#added.wait(options)
    const batch = this.#records
    this.#records = []
    return batch
  }
}
```

The [tested example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/auto-reset-example.ts)
runs on every supported host.

- Sets coalesce while the signal is set, so two sets can wake a single caller. Take all the
  available work after each wait, not one item.
- An interrupted wait consumes nothing. `set()` passes over a waiter whose deadline has expired,
  even if its timer is late, and wakes the next one or stays set.
- A wait consumes the indication when its promise fulfills, even before the caller resumes.
  Interrupting it afterwards does not set the signal again, so finish the work or call `set()`.
- `reset()` clears an indication that nobody has consumed. It cannot take back a wake.

## Conditions

Use a `Condition` when callers wait for different changes to shared state. Update the
state first, then notify. No mutex is required. Unlike a signal, a condition forgets
notifications immediately. Here the counter remembers progress for late callers.

```ts
import { Condition, type WaitOptions } from '@resiliencejs/sync'

export class Progress {
  readonly #changed = new Condition()
  #completed = 0

  finishOne(): void {
    this.#completed++
    this.#changed.notifyAll()
  }

  waitFor(count: number, options?: WaitOptions): Promise<void> {
    return this.#changed.waitUntil(() => this.#completed >= count, options)
  }

  close(): void {
    this.#changed.close()
  }
}
```

`wait()` waits for the next notification that selects it. `waitUntil(predicate, options)`
checks immediately and registers synchronously if false. Use a synchronous boolean
predicate without side effects. Async predicates are unsupported. A throwing predicate
rejects only its own wait, and selection continues.

`notifyOne()` wakes the oldest eligible waiter. Plain waits are always eligible, so
selecting a live plain head takes constant time. If deadline timers are late,
each overdue waiter skipped adds one cleanup step. Mixed waits can require one linear scan. `notifyAll()` wakes all currently eligible waiters. A wakeup reserves nothing.
If other consumers can change the state before you resume, recheck before acting.

Both waits accept `WaitOptions`. Calling `close()` or leaving a `using` block rejects
pending and future waits with `ClosedError`.

## Countdown latches

`CountdownLatch` lets callers wait until a fixed number of reports have arrived. The last
`countDown()` wakes every waiter and lets all later waits through.

```ts
import { CountdownLatch, type WaitOptions } from '@resiliencejs/sync'

export interface Component {
  readonly start: () => Promise<void>
}

/** Starts components together and holds requests until every one of them is ready. */
export class Startup {
  readonly #ready: CountdownLatch

  constructor(components: readonly Component[]) {
    this.#ready = new CountdownLatch(components.length)
    for (const component of components) {
      component.start().then(
        () => this.#ready.countDown(),
        // The last report will never come, so reject the callers instead of leaving them waiting.
        () => this.#ready.close(),
      )
    }
  }

  /** How many components have yet to start. */
  get remaining(): number {
    return this.#ready.remaining
  }

  /** Interrupting it stops this caller's wait. The components keep starting. */
  async request<Result>(send: () => Promise<Result>, options?: WaitOptions): Promise<Result> {
    await this.#ready.wait(options)
    return send()
  }
}
```

The [tested example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/countdown-latch-example.ts)
runs on every supported host.

- `countDown()` reports one completion and returns true. Once the latch has opened or closed, it
  returns false and changes nothing. `remaining` tells how many reports are still needed.
- A latch opens permanently. It cannot be reset, and closing it afterwards has no effect. With a
  count of zero, it is open from the start.
- An interrupted wait leaves the count unchanged. Any caller can report, whether or not it waits.
- `close()` rejects pending and future waits with a `ClosedError` if the latch has yet to open.
  Close it when a report will never come, as `Startup` does. Declare it with `using` to close it at
  the end of a block.

The latch counts reports, not reporters, so make sure that each task reports only once. Unsupported:
adding to the count, and passing a result or an error to the waiters. A caller that waits before making
a report the latch still needs waits for itself.

## Barriers

`Barrier` lets a fixed team wait for each other, round after round. The last participant to
arrive releases the whole round, or generation, and starts a fresh one.

```ts
import { Barrier, type WaitOptions } from '@resiliencejs/sync'

export type Phase = (shard: string) => Promise<void>

export interface Migration {
  readonly shards: readonly string[]
  readonly phases: readonly Phase[]
}

/** Takes every shard through the same phases. No shard starts a phase until all have finished the last. */
export async function migrate({ shards, phases }: Migration, options?: WaitOptions): Promise<void> {
  if (shards.length === 0) return
  const barrier = new Barrier(shards.length)
  await Promise.all(
    shards.map(async (shard) => {
      try {
        for (const phase of phases) {
          await phase(shard)
          await barrier.arriveAndWait(options)
        }
      } catch (error) {
        // This shard will never arrive again, so reject the others instead of leaving them waiting.
        barrier.close()
        throw error
      }
    }),
  )
}
```

The [tested example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/barrier-example.ts)
runs on every supported host.

- `arriveAndWait()` fulfills once the required number of participants have arrived in the current
  round. The next arrival belongs to the next round, even if the released callers have yet to resume.
- An interrupted participant rejects with its original reason and breaks the round, because the
  others could no longer complete it. They reject with a `BrokenBarrierError` whose `cause` is that
  reason. An arrival that was already interrupted or has invalid options also breaks the round.
- While `broken` is true, arrivals reject with the same error. `reset()` opens a fresh round.
- Resetting an occupied round first breaks it for everyone waiting. The error then has no `cause`,
  unless a participant had already been interrupted. With nobody waiting, `reset()` changes nothing.
- Interrupting a participant after its release leaves later rounds alone.
- `close()` rejects pending and future arrivals with a `ClosedError` for good. Close the barrier when
  a participant will never arrive again, as `migrate` does. Declare it with `using` to close it at
  the end of a block.

The barrier counts arrivals, not participants, so each participant must arrive only once per round.
Before a reset, make sure that everyone has seen the breakage. A participant that has not could
otherwise arrive late and join the new round. Unsupported: changing the number of participants, and
running an action or passing a value when a round completes. To wait for work that the waiters do not
take part in, use a [countdown latch](#countdown-latches).

## Interrupting a wait

Interruptible waits accept `WaitOptions`: an `AbortSignal` as `signal`, a
[cancellation scope](https://github.com/jtmthf/resilience/blob/main/packages/cancellation/README.md)
as `scope`, or both. Give the scope a deadline to limit how long the wait can last.

- The first interruption rejects the wait with its original reason. An expired deadline
  rejects with the scope's `DeadlineExceededError`, even if its timer is late.
- A wait that starts already interrupted rejects even if the primitive is ready or closed. If both
  sources were cancelled beforehand, the scope's reason is used.
- An interruption ends only that wait. Other waiters are unaffected, except at a
  [barrier](#barriers), where it breaks the round for them all.
- A wait stops following its sources as soon as it ends. It never starts a timer, and a wait
  that need not pend subscribes to nothing.
- As with any native promise, handle the rejection of a wait that you stop awaiting.

## Semaphores

`Semaphore` limits how many callers proceed at once. `run` holds one unit until its work settles
and returns the work's result, synchronous throw or rejection reason. It starts work immediately
when a unit is free. Otherwise callers wait their turn in arrival order. Use `tryAcquire()` to do
something else instead of waiting. It returns `undefined` on contention.

```ts
import { Semaphore, type WaitOptions } from '@resiliencejs/sync'

export interface Writer {
  /** Waits for its turn. Interrupting it skips the write unless it has already started. */
  save(text: string, options?: WaitOptions): Promise<number>
  /** Skips the write if another is in progress. */
  trySave(text: string): Promise<number | undefined>
}

export function createWriter(write: (text: string) => Promise<number>): Writer {
  const slot = new Semaphore(1)
  return {
    save: (text, options) => slot.run(() => write(text), options),
    async trySave(text) {
      using permit = slot.tryAcquire()
      if (!permit) return undefined
      return await write(text)
    },
  }
}
```

In this [tested writer](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/semaphore-example.ts),
`return await` keeps the permit in scope until the write finishes. A second `trySave` skips
the write while the first is pending. Include `ESNext.Disposable` for TypeScript's `using`.

- Read `capacity`, `available`, `inUse`, `pending` and `closed` at any time. `pending` counts callers that
  have yet to become owners, including those with a unit reserved.
- For explicit ownership, `await semaphore.acquire()` and call `permit.release()` in a
  `finally` block. Only the semaphore can issue permits. The first release returns true
  synchronously and sets `released`. Later releases return false and disposal is harmless.
- A released unit is reserved for the first waiting caller at once and counts toward `inUse`, so
  neither `tryAcquire()` nor a new caller can take it. If nobody else is waiting, a new caller can
  still take another free unit, and might resume before a caller whose unit was just reserved.
- `run` and `acquire` accept `WaitOptions` and follow the rules in [Interrupting a wait](#interrupting-a-wait).
  An interrupted wait leaves the queue, and a unit already reserved for it goes to the next caller.
- Interruption never takes a permit from its owner. `acquire()` transfers ownership when its promise
  fulfills, even if you abort before the next line runs. `run` transfers it as work starts. Work that
  ignores the interruption keeps its unit until it finishes, so pass the work a signal to stop it early.
- `close()` stops admission. `tryAcquire()` throws `ClosedError`, and waiting and future calls to
  `acquire()` and `run()` reject with it. Existing owners keep their permits, even before they resume.

### Weights and resizing

Pass a `weight` when one caller needs several units. It gets them together or waits, and one release
returns them all. Change the limit with `resize()`, or pause admission with `resize(0)`.

```ts
import { Semaphore, type WaitOptions } from '@resiliencejs/sync'

export interface Job<Result> {
  /** Connections the job opens, no more than the pool allows. */
  readonly connections: number
  readonly run: () => Promise<Result>
}

/** Runs jobs in arrival order while the connections they use fit the current limit. */
export class JobRunner {
  readonly #connections: Semaphore

  constructor(maxConnections: number) {
    this.#connections = new Semaphore(maxConnections)
  }

  run<Result>(job: Job<Result>, options?: WaitOptions): Promise<Result> {
    return this.#connections.run(job.run, { ...options, weight: job.connections })
  }

  /** Jobs that have started keep their connections, even above a lower limit. Zero pauses new jobs. */
  limit(connections: number): void {
    this.#connections.resize(connections)
  }

  get waiting(): number {
    return this.#connections.pending
  }
}
```

The [tested job runner](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/weighted-semaphore-example.ts)
runs on every supported host.

- `run`, `acquire` and `tryAcquire` accept `weight`, which defaults to 1.
- Capacity can be zero or any safe integer up to `maxCapacity`, a constructor option that cannot
  change later. It defaults to the initial capacity. To start paused, set it explicitly, as in
  `new Semaphore(0, { maxCapacity: 10 })`.
- A weight above `maxCapacity` could never fit, so it fails at once with a `RangeError`, even if the
  wait is already interrupted or the semaphore is closed. A weight above the current capacity waits
  for a resize.
- Nobody passes the first waiting caller, even if a lighter request would fit. `tryAcquire()` can
  therefore return `undefined` while `available` is above zero. Whoever fits next is admitted as soon as
  capacity grows, a permit is released or the first caller stops waiting.
- Shrinking takes nothing back. Owners and reserved callers keep their weight, so `inUse` can exceed
  `capacity`. `available` stays at zero until enough is released.
- Resizing a closed semaphore has no effect.

Unsupported: a limit on how many callers wait, and changing the weight of a permit. Acquiring again while
holding a permit can deadlock, because the inner call can wait for the outer one to finish. Callers
also wait forever if the capacity never grows to fit the first of them, so give them a deadline.

## Mutexes

`Mutex` lets one caller at a time work on shared state, so that an update cannot overwrite another
that ran between its read and its write. `runExclusive` holds the lock until its work settles and
returns the work's result, synchronous throw or rejection reason. Callers wait their turn in arrival
order.

```ts
import { Mutex, type WaitOptions } from '@resiliencejs/sync'

export interface AccountStore {
  readonly load: () => Promise<number>
  readonly save: (balance: number) => Promise<void>
}

/** An account whose updates each read the balance that the one before them saved. */
export class Account {
  readonly #store: AccountStore
  readonly #updates = new Mutex()

  constructor(store: AccountStore) {
    this.#store = store
  }

  /** Interrupting it skips the update unless it has already started. */
  deposit(amount: number, options?: WaitOptions): Promise<number> {
    return this.#updates.runExclusive(() => this.#add(amount), options)
  }

  /** Rejects without changing the balance if it is too low. */
  withdraw(amount: number, options?: WaitOptions): Promise<number> {
    return this.#updates.runExclusive(() => this.#add(-amount), options)
  }

  /** Adds interest unless another update is in progress. */
  async tryAddInterest(rate: number): Promise<number | undefined> {
    using permit = this.#updates.tryAcquire()
    if (!permit) return undefined
    const balance = await this.#store.load()
    return await this.#add(Math.round(balance * rate))
  }

  async #add(amount: number): Promise<number> {
    const balance = (await this.#store.load()) + amount
    if (balance < 0) throw new RangeError('Insufficient funds')
    await this.#store.save(balance)
    return balance
  }
}
```

The [tested account](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/mutex-example.ts)
runs on every supported host.

- A mutex behaves as a [semaphore](#semaphores) with one unit, without weights or resizing. The same
  rules apply to arrival order, permits, interruption and `close()`.
- Failed work releases the lock, so the next caller proceeds. The mutex does not undo what the work
  changed first. Restore the state yourself or make the change in one step at the end, as `Account` does.
- Work that ignores an interruption keeps the lock until it finishes, so nobody else can update the
  state early. Pass the work a signal to stop it sooner.
- For explicit ownership, `await mutex.acquire()` and call `permit.release()` in a `finally` block, or
  declare the permit with `using`. `tryAcquire()` returns `undefined` if another caller holds the lock
  or is waiting.

Unsupported: acquiring a mutex again while holding it. The inner call waits for the outer one to
finish, so both wait forever unless something interrupts the inner wait. The mutex does not detect
this. Move shared steps into a function that expects the lock to be held, like `#add` above.

A mutex protects state within one process. If other processes update the same store, they need a
transaction or lock there.

## Read-write locks

`ReadWriteLock` lets callers read shared state together, or one caller change it alone. Use it when
reads span an `await` and outnumber writes. If callers mostly write, a [mutex](#mutexes) is simpler.
`read` and `write` hold the lock until their work settles and return the work's result, synchronous
throw or rejection reason.

```ts
import { ReadWriteLock, type WaitOptions } from '@resiliencejs/sync'

export interface PageStore {
  readonly load: (path: string) => Promise<string | undefined>
  readonly save: (path: string, html: string) => Promise<void>
  readonly clear: () => Promise<void>
}

/** Rendered pages in a store that nobody may read while it changes. */
export class PageCache {
  readonly #store: PageStore
  readonly #render: (path: string) => Promise<string>
  readonly #lock = new ReadWriteLock()

  constructor(store: PageStore, render: (path: string) => Promise<string>) {
    this.#store = store
    this.#render = render
  }

  /** Reads a saved page alongside other readers, or renders and saves it alone. */
  async get(path: string, options?: WaitOptions): Promise<string> {
    const saved = await this.#lock.read(() => this.#store.load(path), options)
    if (saved !== undefined) return saved
    // The read has released the lock, so another caller can save the page first. Look again.
    return this.#lock.write(
      async () => (await this.#store.load(path)) ?? (await this.#add(path)),
      options,
    )
  }

  /** Removes every page unless the store is in use. */
  async tryClear(): Promise<boolean> {
    using permit = this.#lock.tryAcquireWrite()
    if (!permit) return false
    await this.#store.clear()
    return true
  }

  async #add(path: string): Promise<string> {
    const html = await this.#render(path)
    await this.#store.save(path, html)
    return html
  }
}
```

The [tested page cache](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/read-write-lock-example.ts)
runs on every supported host.

- Callers wait their turn in arrival order. Consecutive readers proceed together. Once a writer is
  waiting, new readers wait behind it, so a steady stream of readers cannot keep it out. If that writer
  stops waiting, the readers behind it join the current ones at once.
- Two readers, a writer, two readers and another writer therefore take four turns: both readers, the
  writer, both readers, the last writer.
- For explicit ownership, `await lock.acquireRead()` or `lock.acquireWrite()` and call
  `permit.release()` in a `finally` block, or declare the permit with `using`. `tryAcquireRead()` returns
  `undefined` if a writer holds the lock or anyone is waiting, and `tryAcquireWrite()` if anyone holds it
  or is waiting.
- Permits, interruption and `close()` follow the same rules as for a [semaphore](#semaphores), in both
  modes. Work that ignores an interruption keeps its access until it finishes.
- Failed work releases the lock, so the next callers proceed. The lock does not undo what the work
  changed first.

A permit cannot change its mode. To write after reading, let the read finish or release its permit,
acquire the lock again with `write` or `acquireWrite`, and check again what you read, as `get` does
above. Another writer can run in between. To read after writing, release and acquire again too.

Unsupported: waiting for the lock while holding it, in any combination of modes.

- A reader that waits to write waits for itself. So does a writer that waits to read or write.
- A reader that waits to read again can deadlock too, because a writer that arrived in between waits for
  the first read and goes ahead of the second.

The lock does not detect this. The inner call waits forever unless something interrupts it, so move
shared steps into a function that expects the lock to be held, like `#add` above. Like a mutex, the lock
protects state within one process only.

## Resource pools

Use `ResourcePool.use` to borrow one resource until a callback returns, throws or settles.
Each factory call should produce a distinct resource. The pool starts empty and creates
resources on demand, up to a positive safe integer `max`. Creation and destruction both
occupy capacity.

```ts
import { ResourcePool } from '@resiliencejs/sync'

const buffers = new ResourcePool({ max: 2, create: (): Uint8Array => new Uint8Array(4096) })

export function copyChunk(bytes: Uint8Array): Promise<Uint8Array> {
  return buffers.use((buffer) => {
    buffer.set(bytes)
    // Return a copy so the next borrower can overwrite the buffer.
    return buffer.slice(0, bytes.length)
  })
}
```

The [tested example](../../fixtures/compat/tests/resource-pool-example.ts) copies the result
before returning the buffer. Never use a saved resource reference after release. Waiting
for another lease while holding the last slot can deadlock.

To prepare buffers before serving requests, call `warmup(count)`. This
[tested example](../../fixtures/compat/tests/resource-pool-example.ts) leaves room for two more
borrowers after startup.

```ts
export async function prepareBuffers(): Promise<ResourcePool<Uint8Array>> {
  const pool = new ResourcePool({
    max: 2,
    idleTimeout: '30s',
    create: (): Uint8Array => new Uint8Array(4096),
  })
  await pool.warmup(2)
  pool.resize(4)
  return pool
}
```

- Warmup starts enough creations to bring occupied slots to the requested count (zero through
  capacity). It waits for the creations it starts and rejects on factory failure. Waiting callers
  can borrow the results immediately. Warmup sets no ongoing minimum.
- `resize(capacity)` takes a nonnegative safe integer. Growth serves waiting callers immediately.
  Shrink retires excess idle resources first, then excess resources as they arrive or return.
  Existing leases and reservations remain valid. Zero pauses new reservations and direct loans. Creation waits for free capacity,
  including completion of any destruction needed to free a slot.
- Without `idleTimeout`, idle resources stay available until retired or closed. A duration or
  duration string sets a fresh monotonic limit each time a resource becomes idle. The pool uses
  one timer for the earliest expiry and checks again before reuse. Pass a virtual clock as
  `time` to control expiry in tests.

The second callback argument is the lease. Call `lease.invalidate()` to retire a
[damaged resource](#checking-resources) on return. Ordinary application failures leave it reusable. Inside the callback,
release and disposal do nothing so ownership lasts through unwinding.

For manual ownership, write `await using lease = await buffers.acquire()` or call
`await lease.release()` in a finally block. Repeated cleanup is harmless. Once
`lease.released` is true, reading `lease.value` throws `LeaseReleasedError`.

An invalidated resource uses the configured `destroy(value)`, then in its absence
`Symbol.asyncDispose` or finally `Symbol.dispose` if available. Both `create` and
`destroy` may be asynchronous. Failed destruction quarantines that slot without changing the
callback outcome or retrying destruction: see [shutdown and reconciliation](#shutdown-and-reconciliation).
If all slots are quarantined, further borrowers wait until a slot is reconciled or the pool closes.

### Waiting for a resource

Both `use` and `acquire` accept a signal, a [cancellation scope](https://github.com/jtmthf/resilience/tree/main/packages/cancellation#readme)
or both. Creation can outlast the caller that needed it, so the pool stays responsible for the result.

```ts
import { ResourcePool, type CreateContext, type WaitOptions } from '@resiliencejs/sync'

export interface Connection {
  readonly query: (sql: string) => Promise<string>
  readonly close: () => Promise<void>
}

/** Runs queries over a few connections, in arrival order. */
export class Database {
  readonly #connections: ResourcePool<Connection>

  /** `connect` should give up when its signal aborts. */
  constructor(connect: (context: CreateContext) => Promise<Connection>, maxConnections: number) {
    this.#connections = new ResourcePool({
      max: maxConnections,
      create: ({ signal }) => connect({ signal }),
      destroy: (connection) => connection.close(),
    })
  }

  /** Interrupting it skips the query unless it has already started. */
  query(sql: string, options?: WaitOptions): Promise<string> {
    return this.#connections.use((connection) => connection.query(sql), options)
  }

  /** Whether another query would have to wait for one that is running. */
  get saturated(): boolean {
    const { idle, size, capacity } = this.#connections
    return idle === 0 && size === capacity
  }

  /** Rejects queries that have yet to start. Each connection closes once its query finishes. */
  close(options?: WaitOptions): Promise<void> {
    return this.#connections.close(options)
  }
}
```

The [tested database](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/resource-pool-acquisition-example.ts)
runs on every supported host.

- Callers wait in arrival order for whichever resource is ready first, returned or new. The most
  recently returned idle resource is lent first.
- An interrupted caller stops waiting at once with the original reason, and the `signal` of the
  creation it was expecting aborts. If the factory succeeds anyway, the resource goes to the next caller or
  idle storage, or is destroyed if the pool has closed. Until the factory settles, its slot stays occupied,
  so a factory that ignores its signal and never settles holds that slot forever.
- Use the signal only while creating. An interruption can coincide with a factory that has just
  finished, so a resource that keeps following it could stop working while the pool holds it.
- An interruption after the promise fulfills leaves the lease with its caller, even if the caller
  has yet to resume. Work that has started keeps its resource until it finishes.
- A factory failure rejects one caller, the one that the creation was meant for, and the pool never
  retries on that caller's behalf. When a caller is served by another resource first, its creation passes to
  the next caller without one. `warmup` rejects with the first failure among the creations it
  started. Any other failure that no caller was expecting is reported to `onDiagnostic` (`create.failed`),
  unless it is only the cancellation of an abandoned factory call.
- While the pool is open, `size` counts every occupied slot: `idle`, `leased`, `creating`, `validating`,
  `destroying` and `quarantined` (slots whose destruction failed). `leased` includes resources reserved
  for callers about to receive them, who still count as `pending`. `capacity` is `max`. Once the pool
  closes, quarantined slots leave `size`. Reading any of these snapshots takes constant time.
- `close(options?)` rejects waiting and future callers with a `ClosedError`, aborts unfinished creations,
  destroys idle resources and retires leases on return, and waits for all of it before settling. See
  [shutdown and reconciliation](#shutdown-and-reconciliation).

Unsupported: a limit on how many callers wait, and borrowing without waiting.

### Checking resources

A resource can fail while it is idle or while a borrower uses it. Pass `validate` to check each recycled
resource before it is lent, and call `lease.invalidate()` when a borrower finds out first.

```ts
import { ResourcePool, type WaitOptions } from '@resiliencejs/sync'

export interface Connection {
  readonly query: (sql: string) => Promise<string>
  /** Whether the server still answers. Gives up after a second. */
  readonly ping: () => Promise<boolean>
  /** Whether a query failed in a way that leaves the connection unusable. */
  readonly broken: boolean
  readonly close: () => Promise<void>
}

/** Runs queries over connections that the server can drop at any time. */
export class Database {
  readonly #connections: ResourcePool<Connection>

  constructor(connect: () => Promise<Connection>, maxConnections: number) {
    this.#connections = new ResourcePool({
      max: maxConnections,
      create: connect,
      validate: (connection) => connection.ping(),
      destroy: (connection) => connection.close(),
    })
  }

  /** A rejected query keeps its connection, unless it broke it. */
  query(sql: string, options?: WaitOptions): Promise<string> {
    return this.#connections.use(async (connection, lease) => {
      try {
        return await connection.query(sql)
      } finally {
        if (connection.broken) lease.invalidate()
      }
    }, options)
  }
}
```

The [tested database](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/resource-pool-validation-example.ts)
runs on every supported host.

- `validate` returns `true`, or a promise of it, for a healthy resource. Any other result, a throw or a
  rejection discards the resource. The error is not reported, so log it in `validate` if you need it.
- A resource that goes straight from the factory to a caller is not checked. One that has been lent, or idle
  since its creation, is checked each time before it is lent.
- After an unhealthy result the caller keeps its place. It gets the next idle resource that passes, or a new
  one once a slot is free. A new resource is trusted and a factory failure rejects as usual, so an acquisition
  cannot keep replacing resources forever.
- Interrupting a caller does not interrupt the check. Nobody can borrow the resource until it ends. A healthy
  resource then goes to the next caller or idle storage, and is destroyed if the pool has closed. Meanwhile,
  new callers get another idle resource or a new one if there is room.
- A check occupies its slot, counted by `validating`, until it settles. One that never settles holds the slot
  forever, so give it a time limit.
- After a shrink, a resource whose check ends while the pool exceeds its capacity is destroyed, even if healthy.
  An idle resource that has reached its `idleTimeout` is destroyed without a check.
- `invalidate()` cannot be undone, and repeating it has no effect. The borrower keeps access until release,
  when the pool destroys the resource without checking it. After release it does nothing.

Without `validate`, an idle resource is lent at once. With it, even a synchronous check makes the caller
wait a few microtasks.

### Shutdown and reconciliation

`close()` stops admission immediately and drains everything the pool still tracks. A pool declared
with `await using` closes and drains at the end of the block. Failed destructions quarantine their
slots only until reconciliation or closure.

```ts
import {
  ResourcePool,
  type CreateContext,
  type ResourcePoolDiagnostic,
  type WaitOptions,
} from '@resiliencejs/sync'

export interface Session {
  readonly charge: (cents: number) => Promise<string>
  /** Normal close; can fail while leaving the socket open. */
  readonly close: () => Promise<void>
  /** Independent teardown that does not go through the pool's destroy callback. */
  readonly terminate: () => Promise<void>
  readonly broken: boolean
}

export interface PaymentSessionsOptions {
  readonly maxSessions: number
  readonly onDiagnostic?: (diagnostic: ResourcePoolDiagnostic<Session>) => void
}

/** Takes payments over pooled sessions and reconciles sessions that fail to close. */
export class PaymentSessions {
  readonly #sessions: ResourcePool<Session>

  constructor(
    connect: (context: CreateContext) => Promise<Session>,
    { maxSessions, onDiagnostic }: PaymentSessionsOptions,
  ) {
    this.#sessions = new ResourcePool({
      max: maxSessions,
      create: connect,
      destroy: (session) => session.close(),
      onDiagnostic,
    })
  }

  /** A rejected charge keeps its session unless it broke it. Cleanup never changes the outcome. */
  charge(cents: number, options?: WaitOptions): Promise<string> {
    return this.#sessions.use(async (session, lease) => {
      try {
        return await session.charge(cents)
      } finally {
        if (session.broken) lease.invalidate()
      }
    }, options)
  }

  get quarantined(): number {
    return this.#sessions.quarantined
  }

  get usableCapacity(): number {
    return this.#sessions.usableCapacity
  }

  /**
   * Closes failed sessions independently first, then confirms each slot to the pool once.
   * Returns how many slots this call restored.
   */
  async reconcileQuarantined(): Promise<number> {
    let restored = 0
    for (const failure of this.#sessions.destructionFailures) {
      await failure.value.terminate()
      if (this.#sessions.reconcile(failure)) restored++
    }
    return restored
  }

  /**
   * Rejects new charges immediately and drains borrowed sessions once they finish. An interruption
   * in `options` ends only this caller's wait, leaving cleanup running.
   */
  shutdown(options?: WaitOptions): Promise<void> {
    return this.#sessions.close(options)
  }
}

/** Borrows one session from a short-lived pool and drains the pool before returning. */
export async function chargeOnce(
  connect: (context: CreateContext) => Promise<Session>,
  cents: number,
): Promise<string> {
  await using pool = new ResourcePool({
    max: 1,
    create: connect,
    destroy: (session) => session.close(),
  })
  return await pool.use((session) => session.charge(cents))
}
```

The [tested example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/resource-pool-shutdown-example.ts)
runs on every supported host.

- `close(options?)` returns a native promise and starts closure synchronously, even if `options` is
  already interrupted. Queued callers and new `use` and `acquire` calls reject with `ClosedError`,
  running creations have their `CreateContext.signal` aborted with a `ClosedError`, idle resources
  are destroyed and borrowers keep access to their leases until they release them. Their resources
  are then destroyed without a check. `close()` calls with no signal or scope return the same promise.
- `close()` resolves once every tracked creation, check, lease and destruction has finished (`size`
  is then `0`, `idle` is `0` and `destroying` is `0`). If work that settled during shutdown fails, it
  rejects once all tracked work has drained with one failure unchanged or several distinct failures
  in `AggregateError` in failure order. Repeated calls share that result. Failures that already
  settled into quarantine before `close()` were reported through `onDiagnostic` and do not reject it.
- An interruption in `options` (a signal, a scope or its deadline) rejects only that caller's close
  promise with its original reason, even if the pool has already started closing or finishes later.
  Cleanup keeps running and other `close()` calls keep waiting. Once close has completed, a close
  call whose signal is not already aborted returns the settled close promise.
- Asynchronous disposal through `await using` or `pool[Symbol.asyncDispose]()` closes and drains just
  like `close()` with no options.
- A factory that rejects with its signal's reason or an `AbortError` after being told to stop is only
  passing on cancellation: it neither produces a diagnostic nor fails `close()`. A factory that
  produces a resource late has it destroyed before `close()` settles. A factory failure meant for a
  waiting `acquire` or `use` caller rejects that caller. While the pool is open, the first
  failure among the creations that a `warmup` started rejects `warmup()`. Any other unclaimed factory failure is reported
  to `onDiagnostic` with `type: 'create.failed'` and `error` — including one from a `warmup` creation
  still running when `close()` starts — and, if it settles after closure, also fails `close()` (while
  still rejecting `warmup()` if `warmup` started it). Failed destructions always reach `onDiagnostic` as `'destruction.failed'`, whether
  they happen before or during close, and never reject `lease.release()` or change `use`'s outcome.
  Checks (`validate`) are never interrupted: close skips checks not yet started, waits for running
  ones and destroys their candidates. Errors from `validate` count as unhealthy and are not reported.
- `onDiagnostic` is called synchronously once per reported failure. Its errors and returned
  rejections are ignored. Leave it unset to skip building diagnostic records; each quarantined slot
  still stores its failure record until reconciled or closed.
- While open, a failed destruction quarantines its slot. The slot still counts in `size` because the
  resource might still exist, `quarantined` counts quarantined slots, `usableCapacity` is
  `max(0, capacity - quarantined)` and `destructionFailures` lists the `DestructionFailure<T>` records
  in failure order. Each record holds `error` (why destruction failed) and `value` (the resource that
  might still exist) and is the same object reference passed in `diagnostic.failure`. Quarantined
  slots are never lent, never retried with `destroy` and never automatically replaced. Existing
  idle resources above the reduced capacity are retired on failure and on return.
- To restore a quarantined slot, destroy the resource independently outside the pool's `destroy`
  callback (for example with an out-of-band close API), then call `pool.reconcile(failure)` with the
  record. The first reconciliation restores the slot and lets waiting callers use it at once. It
  returns `true` only that once and returns `false` on later calls with the same record or for any
  record that is not currently quarantined in this pool. `reconcile` never calls `destroy` on
  `failure.value` and never touches the resource.
- Quarantine ends at closure (`ADR 0027`). `close()` clears quarantine at once: `quarantined` becomes
  `0`, `destructionFailures` becomes empty and previously quarantined slots stop counting in `size`.
  So a drained pool has `size === 0` even if some destructions failed, and `usableCapacity` is `0`
  because the pool is closed. The pool releases its references to unclosed resources and never
  retries them.

Unsupported: borrowing or reviving after `close()`, and waiting for a borrower that never releases
its lease (`close()` then never settles, though an individual `close({ signal })` wait can still be
interrupted). Confirming a slot with `reconcile` before its resource is independently destroyed can
overcommit physical resources: the pool trusts that confirmation and cannot verify it.

## Keyed mutexes

`KeyedMutex<K>` lets one caller at a time work on each key, while callers of different keys proceed
independently. Use it when a single [mutex](#mutexes) would make unrelated work wait, such as updates to
different accounts. `runExclusive` holds the key until its work settles and returns the work's result,
synchronous throw or rejection reason.

```ts
import { KeyedMutex, type WaitOptions } from '@resiliencejs/sync'

export interface AccountStore {
  readonly load: (id: string) => Promise<number>
  /** Saves every balance in one step, or none of them. */
  readonly save: (balances: ReadonlyMap<string, number>) => Promise<void>
}

export interface Deposit {
  readonly to: string
  readonly amount: number
}

export interface Transfer extends Deposit {
  readonly from: string
}

/** Accounts that each apply one update at a time without holding up the others. */
export class Accounts {
  readonly #store: AccountStore
  readonly #updates = new KeyedMutex<string>()

  constructor(store: AccountStore) {
    this.#store = store
  }

  /** Interrupting it skips the update unless it has already started. */
  deposit({ to, amount }: Deposit, options?: WaitOptions): Promise<void> {
    return this.#updates.runExclusive(
      to,
      async () => {
        const balance = await this.#store.load(to)
        await this.#store.save(new Map([[to, balance + amount]]))
      },
      options,
    )
  }

  /** Rejects without changing either balance if the first is too low. */
  async transfer(transfer: Transfer, options?: WaitOptions): Promise<void> {
    const { from, to } = transfer
    if (from === to) throw new RangeError('A transfer needs two accounts')
    // Opposite transfers would wait for each other if each took its own account first.
    const [first, second] = from < to ? [from, to] : [to, from]
    await this.#updates.runExclusive(
      first,
      () => this.#updates.runExclusive(second, () => this.#move(transfer), options),
      options,
    )
  }

  /** Expects both accounts to be held. */
  async #move({ from, to, amount }: Transfer): Promise<void> {
    const [source, target] = await Promise.all([this.#store.load(from), this.#store.load(to)])
    if (source < amount) throw new RangeError('Insufficient funds')
    await this.#store.save(
      new Map([
        [from, source - amount],
        [to, target + amount],
      ]),
    )
  }
}
```

The [tested accounts](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/keyed-mutex-example.ts)
run on every supported host.

- Each key follows the rules of a [mutex](#mutexes): callers wait in arrival order, work that ignores an
  interruption keeps the key until it finishes, and failed work frees it. A slow or stuck owner delays
  only callers of its own key.
- For explicit ownership, `await mutex.acquire(key)` and call `permit.release()` in a `finally` block, or
  declare the permit with `using`. `tryAcquire(key)` returns `undefined` if another caller holds the key or
  is waiting for it.
- Keys are compared as a `Map` compares them. An object is equal only to itself, so lock by its ID if
  callers can hold different copies of it.
- A key is remembered only while somebody holds it or waits for it, and forgotten in the same turn that
  frees it. There is no timer and nothing to delete. `size` counts the remembered keys.
- `close()` rejects waiting and future callers of every key with a `ClosedError`. Owners keep their
  permits, and `size` reaches zero once they release them.

### Holding several keys

Take several keys in the same order everywhere, as `transfer` does above. Two callers that each hold one
key and wait for the other's would wait forever, unless something interrupts one of them. Sort the keys by
any rule that never changes, such as comparing IDs with `<`. Leave out duplicates, because a caller that
waits for a key it already holds waits for itself.

Unsupported: taking several keys in one step, a limit on how many keys are in use, removing a key that is in
use, and acquiring a key again while holding it. The mutex does not detect a deadlock, so pass an
interruption if you cannot guarantee the order. Like a mutex, it protects state within one process only.

## Keyed semaphores

`KeyedSemaphore<K>` limits how much work proceeds at once on each key, while callers of different keys
proceed independently. Use it when one busy tenant must not use up a [semaphore](#semaphores) that others
share. Every key has the same capacity, set in the constructor. `run` holds one unit, or the `weight` you
pass, until its work settles and returns the work's result, synchronous throw or rejection reason.

```ts
import { KeyedSemaphore, type WaitOptions } from '@resiliencejs/sync'

export interface Report {
  readonly tenant: string
  /** Queries the report runs at once, no more than the limit for each tenant. */
  readonly queries: number
}

/** Builds reports while each tenant stays within its own share of the database. */
export class Reports {
  readonly #build: (report: Report) => Promise<string>
  readonly #queries: KeyedSemaphore<string>

  constructor(build: (report: Report) => Promise<string>, queriesPerTenant: number) {
    this.#build = build
    this.#queries = new KeyedSemaphore(queriesPerTenant)
  }

  /** Waits only for reports of the same tenant. Interrupting it skips a report that has yet to start. */
  build(report: Report, options?: WaitOptions): Promise<string> {
    const { tenant, queries } = report
    return this.#queries.run(tenant, () => this.#build(report), { ...options, weight: queries })
  }

  /** Builds the report now, or returns undefined if its tenant is too busy. */
  async tryBuild(report: Report): Promise<string | undefined> {
    using permit = this.#queries.tryAcquire(report.tenant, { weight: report.queries })
    if (!permit) return undefined
    return await this.#build(report)
  }

  get activeTenants(): number {
    return this.#queries.size
  }
}
```

The [tested reports](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/keyed-semaphore-example.ts)
run on every supported host.

- Each key follows the rules of a [weighted semaphore](#weights-and-resizing): a caller gets its whole
  weight or waits, nobody passes the first waiting caller, and work that ignores an interruption keeps its
  weight until it finishes. A saturated or stuck key delays only its own callers.
- A weight above `capacity` could never fit, so it fails at once with a `RangeError`.
- For explicit ownership, `await semaphore.acquire(key, { weight })` and call `permit.release()` in a
  `finally` block, or declare the permit with `using`. `tryAcquire(key, { weight })` returns `undefined` if
  the weight does not fit or another caller is waiting for the key.
- Keys are compared, remembered and counted by `size` as in a [keyed mutex](#keyed-mutexes). A key lasts
  until its last owner releases and nobody waits for it. It then starts afresh with its full capacity.
- `close()` rejects waiting and future callers of every key with a `ClosedError`. Owners keep their
  permits, and `size` reaches zero once they release them.

The limit applies to each key alone, so the total grows with the number of keys in use. To bound the total
as well, run the work inside a [semaphore](#semaphores) that all keys share, and take the key first so that
a caller waiting for its key holds none of the shared capacity.

Unsupported: a different capacity for some keys, changing the capacity, a limit on how many keys are in
use, removing a key that is in use, and taking several keys in one step. Acquiring a key again while holding
it can deadlock, and so can holding one key while waiting for another. [Take several
keys](#holding-several-keys) in the same order everywhere. The limit covers one process only, so several
instances of a service each allow the full capacity.

## Singleflight

When several callers need the same thing at the same time, `Singleflight` runs the work once and gives
them all its outcome. The first caller's work runs, and callers that arrive before it finishes wait for it.

```ts
import { Singleflight, type WaitOptions } from '@resiliencejs/sync'

export interface User {
  readonly id: string
  readonly name: string
}

/** Sends one request, which stops if the signal aborts. */
export type FetchUser = (id: string, signal: AbortSignal) => Promise<User>

/** Looks users up with at most one outstanding request for each. */
export class UserDirectory {
  readonly #fetchUser: FetchUser
  readonly #lookups = new Singleflight<string, User>()

  constructor(fetchUser: FetchUser) {
    this.#fetchUser = fetchUser
  }

  /** Callers share the user they receive, so they must not change it. Interrupting a call ends only that call. */
  find(id: string, options?: WaitOptions): Promise<User> {
    return this.#lookups.run(id, ({ signal }) => this.#fetchUser(id, signal), options)
  }

  /** Stops lookups, cancels outstanding requests and waits for them to finish. */
  close(): Promise<void> {
    return this.#lookups.close()
  }
}
```

The [tested directory](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/singleflight-example.ts)
runs on every supported host.

- Every caller receives the same result or error, not a copy. Only the first caller's work runs, so the key
  must identify everything that affects the outcome, such as the user whose permissions apply.
- Nothing is cached. The key is forgotten as soon as the work finishes, and the next caller starts again.
  Calls made in the same turn always share, even if the work finishes without waiting.
- `run` accepts `WaitOptions` and follows the rules in [Interrupting a wait](#interrupting-a-wait). An
  interruption ends only that caller's wait. The first caller has no special role and can leave too.
- Give the work the `signal` it receives, not one that belongs to a caller. It follows no caller's signal,
  scope or deadline. When the last caller leaves, it aborts with a `CancellationError`. When the work
  finishes, it aborts with a `ScopeDisposedError`, so anything left running can stop.
- If every caller leaves, the key stays reserved until the work finishes. A caller that arrives before then
  waits for a fresh flight that starts after it finishes, and never receives the abandoned result, error or
  cancellation. Work that ignores cancellation keeps the key until it settles. If abandoned work fails with
  nobody waiting, the error is not reported.
- Callers that wait for a fresh flight share it. The first caller whose wait is still pending when the
  abandoned work finishes supplies its work, and the others share its outcome. Interrupting one of them
  removes it from the queue without disturbing the others.
- Read `size`, `pending` and `closed` at any time. `size` counts keys with an outstanding flight, including
  abandoned work that has yet to finish. `pending` counts callers waiting for an outcome, including those
  queued behind abandoned work.
- `close()` rejects waiting and future callers with a `ClosedError`, cancels active work and returns a
  promise that fulfills once every outstanding flight has finished. Repeated calls return the same promise.
  Declare it with `await using` to close at the end of a block; disposal waits for the same drain.
- Different keys proceed independently. Keys are compared as a `Map` compares them. An object is equal only
  to itself, so use its ID if callers can hold different copies of it.

Unsupported: work that waits for its own key, directly or through the work of another key, because it waits
for itself. The flight does not detect the deadlock, but a caller can still interrupt its own wait. Do not
share anything that only one caller can own, such as a permit or a lease. Every caller would get the same
one, and the first to release it would take it from the others. Have each caller acquire its own. There is
no forced removal of live keys: `close()` waits for uncooperative work before it completes.

## Task groups

Use `withTaskGroup` when the caller needs one result but all the work must finish
before it can use that result. In this [tested example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/task-group-example.ts)
the title and assets load together. Even a cached title waits for the assets.

```ts
import { withTaskGroup, type WaitOptions } from '@resiliencejs/sync'

/** Return the page title once its assets are ready too. */
export function preparePage(
  page: { title(): Promise<string>; loadAssets(signal: AbortSignal): Promise<void> },
  options?: WaitOptions,
): Promise<string> {
  return withTaskGroup((group) => {
    void group.spawn(({ signal }) => page.loadAssets(signal))
    return group.spawn(() => page.title())
  }, options)
}
```

For explicit membership, create a `new TaskGroup(options)`. Each `spawn(work)`
registers the child, calls it immediately and returns a native promise for its
result. Children can spawn more work while membership is open. A child can
ignore its context or read its shared `signal` and inherited `deadline`.
Pass a scope or signal in the group options to cancel the whole group.

Call `join()` to close membership and wait for all children. Later spawns throw
`ClosedError` synchronously. Repeated joins deliver the same outcome. Passing
a signal or scope to `join` interrupts only that wait. You can join again.
Calling `cancel(reason)` closes membership and signals the children. If they
finish successfully, the join still rejects with the cancellation reason.

### Failures and disposal

By default, the first child to fail closes the group and cancels its siblings.
Set `failureMode: 'collect'` when the children are independent and should all
run to completion. This [tested example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/task-group-failures-example.ts)
collects the failures of uploads, and stops a background task once a job ends.

```ts
import { TaskGroup, withTaskGroup, type WaitOptions } from '@resiliencejs/sync'

export interface Mirror {
  upload(release: string, signal: AbortSignal): Promise<void>
}

/** Upload to every mirror, even if some fail. */
export function publish(
  { release, mirrors }: { release: string; mirrors: readonly Mirror[] },
  options?: WaitOptions,
): Promise<void> {
  return withTaskGroup(
    (group) => {
      for (const mirror of mirrors) {
        void group.spawn(({ signal }) => mirror.upload(release, signal))
      }
    },
    { ...options, failureMode: 'collect' },
  )
}

export interface Job {
  run(): Promise<string>
  /** Renews the claim on the job until the signal aborts. */
  renew(signal: AbortSignal): Promise<void>
}

/** Keep the claim on a job while it runs, then stop renewing it. */
export async function runClaimed(job: Job): Promise<string> {
  await using group = new TaskGroup()
  void group.spawn(({ signal }) => job.renew(signal))
  return await job.run()
}
```

- The group observes every child, even if you ignore the promise from `spawn` or
  `track` or catch its rejection. Handle an expected failure inside the child.
- Once every child has finished, one failure rejects the join unchanged. Several
  reject it with an `AggregateError` whose `errors` follow spawn order. Children
  that reject with the same reason count as one failure.
- After the group is cancelled, a child that rejects with `signal.reason` or
  with an `AbortError` caused by it is not a failure. Neither is a child whose
  `spawn` or `track` the cancelled group refused. The same goes for an
  `AggregateError` or `SuppressedError` made up only of such rejections and
  without a `cause` of its own. Any other rejection is a failure and outranks the cancellation reason.
  Rethrow `signal.reason` unchanged if you catch it.
- If the callback of `withTaskGroup` throws, the group cancels its children in
  either mode and waits for them. The callback's error comes first in the
  `AggregateError` if children failed independently too. An error that only passes
  on their failures and cancellations, such as that of `Promise.any`, is not added.
- `await using` cancels children that are still running and waits for them. That
  cancellation is not an error. Disposal rejects with a failure or an earlier
  cancellation that no `join` has reported, and reports it only once. An
  interrupted `join` has not reported it. If disposal cancelled a child, a later
  `join` rejects with a `ScopeDisposedError`.
- If the block throws while disposal also rejects, JavaScript combines both in a
  `SuppressedError`. Await `join()` inside the block to handle failures there.

A child must return all its asynchronous work. Detached work cannot be joined.
A child awaiting its own group's join deadlocks, and a child that ignores
cancellation can keep the group waiting indefinitely.

### Tracking operations

An operation that times out can leave its work running. `spawn` follows only the
promise it receives, so a group could finish while that work still uses a shared
resource. Pass `track` a function that starts the operation and returns its
handle. In this [tested example](https://github.com/jtmthf/resilience/blob/main/fixtures/compat/tests/task-group-handles-example.ts)
a query that ignores its timeout keeps its connection out of the pool.

```ts
import { compose, readOnly, timeout, type ExecutionOptions } from '@resiliencejs/core'
import { withTaskGroup, type ResourcePool } from '@resiliencejs/sync'

const queries = compose(timeout('2s'))

export interface Connection {
  query(sql: string, signal: AbortSignal): Promise<number>
}

/** Count orders and returns together. A connection goes back only after both queries stop. */
export function countActivity(
  pool: ResourcePool<Connection>,
  { runtime }: Pick<ExecutionOptions, 'runtime'> = {},
): Promise<{ orders: number; returns: number }> {
  return pool.use((connection) =>
    withTaskGroup(async (group) => {
      const count = (table: string): Promise<number> =>
        group.track(() =>
          queries.start(({ signal }) => connection.query(`select count(*) from ${table}`, signal), {
            semantics: readOnly(),
            runtime,
          }),
        )
      const [orders, returns] = await Promise.all([count('orders'), count('returns')])
      return { orders, returns }
    }),
  )
}
```

- The promise from `track` resolves with the value of a successful outcome and
  rejects with the error of any other. The group acts on that outcome at once,
  but finishes only after the operation's `quiescence`.
- The function runs immediately, after the group has registered the child. If it
  throws, the child fails. A closed group throws `ClosedError` without calling
  it. It must return the handle itself, because the group cannot follow work
  behind a promise for one.
- Cancelling the group cancels the operation, so there is no need to pass it the
  group's signal or deadline. If the operation belongs to another, pass that
  context as its `parent`.
- An operation that enforces its own deadline fails with its own error, even if
  the group's deadline passes at the same time. A `RepetitionTimeoutError` also
  counts as a failure, because it carries the last outcome.
- Any object with `cancel`, `outcome` and `quiescence` works, as described by
  `TrackableHandle`. This package does not depend on `@resiliencejs/execution`.
