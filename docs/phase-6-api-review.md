# Phase 6 public API review

[Issue #243](https://github.com/jtmthf/resilience/issues/243) explores the
[agreed behavior](phase-6.md) before we commit to signatures. Names and option shapes below
are proposals. Only the execution, time and existing policy APIs are available today.

Keep queues, strategies, gates, bulkheads and drain and shutdown controllers in
`@resiliencejs/admission`, usable without execution. Keep permits and synchronization in
`@resiliencejs/sync`. Add `limitConcurrency`, `admit` and `AdmissionRejectionError` in
`@resiliencejs/policies`. Defer `@resiliencejs/core` exports until we measure bundle cost.

## Shared HTTP client

Create one policy at client construction. Read the body inside the attempt so the limit covers
the connection through body consumption.

```ts
import { compose, readOnly } from '@resiliencejs/execution'
import { fallback, retry, timeout } from '@resiliencejs/policies'

const client = limitConcurrency(8)
const read = (url: string) =>
  client.executeOutcome(async ({ signal }) => {
    const response = await fetch(url, { signal })
    return response.text()
  })
```

Eight concurrent reads each cost one. With all eight busy, the ninth gets a rejected outcome
immediately, with zero attempts. No queue settings or request type are needed. The client disposes
the policy and its private gate at teardown. Constructing the policy inside `read` would give each
call its own eight slots.

For two pipelines sharing one provider, let the application own a gate. The same gate also
protects a standalone probe.

```ts
const provider = new Gate({ concurrency: 8 })
const pages = admit(provider)
const downloads = admit(provider, { weight: 2 })
const wholeRead = compose(pages, retry(), timeout('1s'))
const perCall = compose(retry(), downloads, timeout('1s'))

const cached = compose(
  fallback('offline', {
    when: (result) => result.kind === 'rejected' && result.error instanceof AdmissionRejectionError,
  }),
  wholeRead,
)
const status = await cached.execute(() => 'online', { semantics: readOnly() })

const probe = provider.tryAcquire()
if (probe.kind === 'rejected') {
  reportBusy(probe.reason)
} else {
  try {
    await ping()
  } finally {
    probe.permit.release()
  }
}
```

`acquire({ signal, maxWait: Duration.parse('50ms') })` on a gate configured for waiting returns the same
union asynchronously. Neither path jumps waiting callers. A standalone owner releases even
after cancellation. Disposing either adapter leaves the gate usable by the other. The application
closes it after both clients stop.

`wholeRead` holds one unit across attempts and backoff. `perCall` requests two each invocation.
On success the adapter immediately registers release with `context.defer()` before calling downstream.
If a timed-out attempt ignores cancellation, even a permitted overlapping retry can encounter
capacity still held by that attempt. Observe the attempt count and available weight through
quiescence, including when the caller has already received a timeout.

A refusal becomes a rejected outcome carrying an `AdmissionRejectionError` (a `RejectionError`)
with the gate's reason and affected limit where applicable. Health impact is neutral.
Retry skips it by default. For safe reads, an explicit
`retry({ when: r => r.kind === 'rejected' && r.error instanceof AdmissionRejectionError && r.error.reason.kind === 'capacity' })`
outside admission retries only that refusal. Keep fallback outside too. A gate's own elapsed
wait yields `wait-expired`. Cancellation and inherited deadline expiry remain interruptions.
Zero wait permits immediate success, while an expired inherited deadline rules it out.

## Model gateway

Give the gateway one long-lived bulkhead. Type the request once so every selector sees the same
input. Inject it through an execution attribute to share a single pipeline.

```ts
import { AttributeKey, Attributes, keyedIdempotent } from '@resiliencejs/execution'

type Generation = {
  id: string
  provider: symbol
  tenant: { account: bigint }
  workload: 'interactive' | 'evaluation'
  units: number
}
const request = new AttributeKey<Generation>('generation')
const gateway = new Bulkhead<Generation>({
  concurrency: 64,
  waiting: { count: 80, weight: 160 },
  weight: (g) => g.units,
  priority: (g) => (g.workload === 'interactive' ? 10 : 0),
  partitions: {
    provider: {
      key: (g) => g.provider,
      maxKeys: 4,
      concurrency: 32,
      waiting: { count: 40, weight: 80 },
    },
    tenant: {
      key: (g) => g.tenant,
      maxKeys: 500,
      concurrency: 8,
      waiting: { count: 4, weight: 12 },
    },
    workload: {
      key: (g) => g.workload,
      maxKeys: 2,
      concurrency: 48,
      waiting: { count: 60, weight: 120 },
    },
  },
  order: { fairBy: 'tenant', within: 'priority', bypass: { count: 3 } },
  shed: { belowPriority: 5, utilization: { enter: 0.9, recover: 0.7 } },
})
const generation = admit(gateway, {
  maxWait: '200ms',
  select(context) {
    const input = context.attributes.get(request)
    if (!input) throw new Error('Missing generation')
    return input
  },
})
const generate = compose(retry({ maxAttempts: 2 }), generation, timeout('2s'))
```

Evaluate selectors once per invocation. Reuse a canonical tenant object per account or select
`g.tenant.account` directly. A fresh object per request defeats isolation under Map equality.
The provider symbol and workload string occupy separate dimensions. At the key bound, reclaim
idle keys or return `key-limit` without displacing live owners.

Suppose A uses six units and asks for four. It waits, charging one waiter and four units of
demand against every applicable waiting bound. It holds no additional execution units.
B can use four free provider units while A is tenant-blocked. When A fits all limits, reserve
all four dimensions together. A fourth waiting job weighing four cannot join three such jobs
even though the count limit allows four. Return `queue-full`. A nine-unit job exceeds the
tenant maximum even when idle and gets `weight-exceeded`.

Charge deficit round robin by admitted units across tenants. Within a tenant prefer interactive
work. Stop younger jobs bypassing an older job at its bottleneck after three passes, assuming
owners eventually release. At 90% utilization shed new evaluations until recovery at 70%.
Optional displacement returns `evicted` to the displaced waiter. Neither shedding nor downward
resizing revokes active ownership.

### Returning a stream

Assume the provider honors the same idempotency key on retries. Its `finished` promise settles
only when generation and resource use end, even on failure. Wire consumer disconnect to
`stop` in the application stream adapter as well.

```ts
function startGeneration(input: Generation, signal: AbortSignal) {
  return generate.start(
    async (context) => {
      const lifetime = new AbortController()
      context.onCancel((reason) => lifetime.abort(reason))
      const job = await openGeneration(input, lifetime.signal)
      context.defer(() => job.finished)
      return job.stream
    },
    {
      attributes: new Attributes().with(request, input),
      semantics: keyedIdempotent(input.id),
      signal,
    },
  )
}

const handle = startGeneration(input, signal)
const result = await handle.outcome
if (result.kind === 'success') deliver(result.value)
await handle.quiescence
```

The attempt signal can abort on normal scope closure. Give the provider its own signal and
forward interruption through `onCancel`, which skips normal completion. Keep a way to stop
undelivered jobs if settlement loses a race with cancellation.

Deliver on settlement. The supervisor can join quiescence separately. Returning just the
stream would lose the lifetime signal. Even with zero outstanding physical attempts, deferred
cleanup can keep the permit live. Probe the saturated tenant before and after resolving
`finished`. A late cleanup error goes to diagnostics and cannot retry a delivered stream.
The attempt timeout bounds opening the stream. The application owns cancellation after delivery.

### Maintenance and shutdown

```ts
const cycle = gateway.drain()
gateway.resume()
const maintenance = await cycle

const shutdown = new Shutdown({
  grace: '10s',
  cancellationWait: '2s',
  stages: [
    { server: { stop: () => closeServer(), cancel: () => server.closeAllConnections() } },
    { jobs: { stop: () => jobs.stop(), cancel: () => jobs.cancel() } },
    { gateway: () => gateway.drain({ backlog: 'reject' }) },
    { providerA: () => providerA.dispose(), providerB: () => providerB.dispose() },
  ],
})
const report = await shutdown.run({ signal: observerSignal })
if (report.kind === 'incomplete') record(report.stopping, report.waiting, report.failures)
const { failures } = await shutdown.quiescence
```

A normal drain finishes accepted waiters. Resuming a pending cycle resolves it as resumed.
Live registrations count toward the next cycle. For dynamic workers, hold a drain controller
registration from worker start through cleanup and release it in `finally`. Close registration
atomically with checking for zero participants.

Serialize maintenance against permanent shutdown. Reject the backlog on shutdown, stop active
jobs after grace and keep tracking any that ignore cancellation. After the second budget expires,
return an immutable incomplete report. Delay dependent disposal until owners finish, then run
independent provider disposals together and surface late failures separately. Interrupting one
observer's wait leaves the shared shutdown running. Host signals and termination stay in the app.

## Standalone queues

```ts
const values = new Queue<undefined | null | symbol>()
values.tryEnqueue(undefined)
const next = values.tryDequeue()
if (next.kind === 'item') consume(next.value)

const handoff = new Queue<Generation>({
  capacity: { count: 0 },
  waiters: { producers: 2, consumers: 4 },
})
const sent = await handoff.enqueue(input, { signal })
```

The first result is an item containing `undefined`. A second immediate read reports empty.
The second queue buffers nothing. An interrupted producer keeps responsibility until a consumer
takes ownership. Cancellation after transfer cannot revoke it. Each side waits in FIFO order.
Use `for await (const item of handoff.items({ signal }))` for one cancellable worker.
Breaking leaves other workers running. Close intake to drain buffered values or dispose to
interrupt waits and recover remaining items through discard handling.

### Ordering and overflow

```ts
import { Duration, MonotonicInstant } from '@resiliencejs/time'

type Job = { due: MonotonicInstant; ready: MonotonicInstant; cost: number; urgent: boolean }
const jobs = new Queue<Job>({
  capacity: { count: 10, weight: 20 },
  waiters: { producers: 3, consumers: 2 },
  weight: (job) => job.cost,
  order: { compare: (a, b) => MonotonicInstant.compare(a.due, b.due) },
  overflow({ incoming, buffered }) {
    if (!incoming.value.urgent) return { kind: 'wait' }
    const victims = buffered.filter((entry) => !entry.value.urgent)
    if (victims.length < 2) return { kind: 'reject' }
    return { kind: 'evict', entries: victims.slice(0, 2) }
  },
  onDiscard: (job, reason) => recover(job, reason),
  watermarks: { count: { high: 8, low: 3 }, weight: { high: 16, low: 6 } },
})
```

Negative comparison puts the earlier deadline first. Equal deadlines preserve arrival order.
Ordering alone never expires a job. A bounded queue waits by default. Choose rejection to retain
producer ownership or drop incoming, oldest or lowest priority (with numeric priority) to
route losses through discard handling. Here two three-unit victims can make room for six at
full weight. If they free only five, commit nothing. Validate the entire nomination against
both bounds, then insert and evict atomically before invoking recovery once per loss.
Report recovery failures separately.

For timed eligibility, replace the comparator with a scheduler. This one prefers the first ready
entry in the supplied order and asks for one future wake-up when all are delayed.

```ts
const delayed = new Queue<Job>({
  order: {
    schedule({ eligible, now }) {
      let wake: MonotonicInstant | undefined
      for (const entry of eligible) {
        const at = entry.value.ready
        if (MonotonicInstant.compare(at, now) <= 0) return { kind: 'select', entry }
        if (!wake || MonotonicInstant.compare(at, wake) < 0) wake = at
      }
      return wake ? { kind: 'wake', at: wake } : { kind: 'wait' }
    },
  },
})
```

Use one monotonic reading for expiration and selection. Recheck interruption before handoff.
Strategies receive read-only views and decide synchronously without mutation or reentry.
An invalid selection, nonfuture wake or throw leaves state unchanged. Surface autonomous
failures to pending callers and diagnostics. Custom order owns progress. For built-in aging try
`order: { priority: job => job.urgent ? 10 : 0, ageByOneEvery: '1s' }`. With bounded initial
priorities and continuing service, old jobs can outrank new arrivals. Reject aging with a comparator.

### Deadlines and backpressure

```ts
await jobs.whenReady({ weight: job.cost, signal })
const offered = await jobs.enqueue(job, {
  signal,
  maxWait: Duration.parse('50ms'),
  item: { lifetime: Duration.parse('2s'), deadline: job.due },
})
const delivery = await jobs.dequeue({ signal, maxWait: Duration.parse('100ms') })
```

Pause the source when either level is at high water and resume once both are at low water. Readiness reserves nothing. Another
producer can win, so inspect `offered` before giving up ownership. The 50 ms starts at enqueue,
excluding readiness. Use a shared absolute deadline for a single producer budget. Reject cost
above 20 immediately. An accepted job expires at the earlier of two seconds after acceptance
and its absolute due instant, even when idle. The consumer's 100 ms bounds only that wait.
Recover expired values with a distinct reason from overflow or disposal.

## Inference review

This isolated probe captures the proposed generic relationships. Copy the block into
`probe.ts` and run `pnpm exec tsc --ignoreConfig --strict --noEmit --target es2022 probe.ts`.
The positive assignments and expected errors pass together. Removing the payload annotation
from an empty constructor leaves no inference source. Later enqueues cannot refine it.

```ts
declare function queue<T>(options?: { compare?: (left: T, right: T) => number }): {
  tryEnqueue(value: T): void
  tryDequeue(): { kind: 'empty' } | { kind: 'item'; value: T }
}
declare function partition<T, K>(key: (value: T) => K): (value: T) => K

type Payload = { id: symbol; tenant: { account: bigint }; rank: number }
declare const payload: Payload
const ranked = queue({ compare: (a: Payload, b) => a.rank - b.rank })
// @ts-expect-error missing payload fields
ranked.tryEnqueue({ rank: 1 })
const mixed = queue<Payload | null | undefined>()
mixed.tryEnqueue(undefined)
const taken = mixed.tryDequeue()
if (taken.kind === 'item') {
  const value: Payload | null | undefined = taken.value
  // @ts-expect-error delivery does not exclude null or undefined
  const required: Payload = taken.value
}
const byTenant = partition((p: Payload) => p.tenant)
const byId = partition((p: Payload) => p.id)
const account: bigint = byTenant(payload).account
const id: symbol = byId(payload)
// @ts-expect-error object identity is preserved
const nameOfTenant: string = byTenant(payload)
```

These checks exercise candidate signatures only. A selector with a typed parameter infers both
input and key. A single shared key generic across heterogeneous dimensions would force a union
or reject valid selectors. Preserve each selector's return type if exposing typed key diagnostics.

## Choices still open

| Example   | Recommendation and remaining question                                                                                                                                                                                                               |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Client    | Keep one numeric argument and immediate refusal. Should borrowing appear as an overload on the limiter or a separate discoverable `admit` adapter?                                                                                                  |
| Gateway   | Naming dimensions once makes `fairBy` easy to find. Can a builder infer valid dimension names and key-specific diagnostics without repeating `Generation`? Decide whether to share waiting defaults across dimensions while keeping bounds visible. |
| Streaming | Prefer explicit deferred completion. Should the adapter offer an attribute-key overload to avoid repeating the missing-input guard?                                                                                                                 |
| Queue     | Keep one payload parameter. Should order and overflow use named factories for autocomplete or inline discriminated options for contextual typing?                                                                                                   |
| Shutdown  | Keep one shared lifecycle. Late failures arrive on the final report, which `quiescence` fulfills with, and as events.                                                                                                                               |

## Verification when the APIs land

Before each new concurrent protocol, check a bounded model following [ADR 0028](adr/0028-model-synchronization-protocols-in-tla.md).
Turn the examples into portable tests at public boundaries. Use controlled clocks and cancellation
to race handoff, expiry, late timers and resume. Assert deliveries, discard ownership, snapshots,
permit availability and progress. Through public pipelines assert classification, attempts,
fallback, both retry orders, settlement and quiescence. Avoid internal hooks.
Compile against built exports in the compatibility fixtures across Node.js, Chromium, Workers,
Bun and Deno. Check pipeline inference across supported compiler versions there. Keep ordinary rejected
usage in package type tests and verify packed identities separately. Run the
[overload workloads](phase-6.md#verification) separately from performance measurements.

## Standalone concurrency and task pools

Nothing in this section is available yet. The [policy API spec](https://github.com/jtmthf/resilience/issues/296) replaces the policies, pipelines and execution handles in the examples above, so adapt those before building on them.

```ts
const limit = concurrency(5)
const user = await limit.run(({ signal }) => fetchUser(id, signal))

const getUser = limit.wrap(({ signal }, id: string) => fetchUser(id, signal))
const getAccount = limit.wrap(({ signal }, id: string) => fetchAccount(id, signal))
```

All three share five places. Calls [wait by default](adr/0035-wait-by-default-when-a-limit-is-full.md), alone and inside a policy. `concurrency(5, { maxWaiting: 100 })` bounds the calls that wait.

### Task pool responsibilities

Use task pool as the working term for the owner of submitted work. The public name remains open. [ADR 0038](adr/0038-separate-submission-from-execution.md) records the boundary.

A pool owns the backlog and can be reused across independent submissions. It starts a job only when a place is free, so that wait falls outside any timeout in the job's own policy. A [task group](../packages/sync/src/task-group.ts) starts children immediately and closes on join, while a pool needs deferred starts and repeated waits for idle. Like a task group, it delivers each result promptly and holds capacity until the work has stopped.

Expose active and pending counts. Resizing to zero pauses new starts and shrinking preserves running work. Keep `cancelPending()` separate from cooperative `cancelRunning()`. A reusable `onIdle()` waits without closing admission. Permanent `close()` lets accepted calls finish under [ADR 0036](adr/0036-drain-accepted-calls-on-scheduler-close.md). Closing while paused needs an explicit rule.

## Collection workloads

Start with mapping and iteration. Provide separate collecting and streaming calls over lazy synchronous and asynchronous sources. Require a finite positive local concurrency limit, a shared limiter, or both. A local limit can restrict one batch within a shared allowance. Compose resilience per item through wrapped functions and preserve tracking through quiescence.

Deliver results in input order by default, with completion order available. Follow [ADR 0037](adr/0037-bound-outstanding-inputs.md) for intake. A collecting call accumulates the output array even when intake is bounded.

Fail fast by default. Report the failure promptly, stop intake, close the source where supported, cancel this mapping's pending work and request cooperative cancellation of its running work. Early consumer exit initiates the same cleanup. Other mappings using a shared limiter keep running. Also support finishing with aggregated failures or delivering individual outcomes.

Consider filtering, finding, predicate checks and running collections of functions as further workloads. Names, package placement and delivery phase remain open.
