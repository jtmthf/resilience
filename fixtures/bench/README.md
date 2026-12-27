# Benchmarks

Compares the overhead that `@resiliencejs/core` adds to each operation with that of other popular
libraries. Run it on an otherwise idle machine. It takes about a minute.

```sh
pnpm bench                  # every scenario
pnpm bench retry timeout    # only these
```

The [scenarios](src/scenarios.ts) configure each library to do the same job, then check its result
and how often it called the work before measuring. Each case runs in its own process, in a different
order each round. Time is the median of three rounds, beside the fastest and slowest. Allocation is
an estimate from a separate run with a larger young generation.

## Reading the results

- The work finishes immediately, so these numbers show overhead alone. Compare them with the duration
  of a real call: 50 µs is 0.1% of a 50 ms request.
- The libraries do not offer the same guarantees. Only Resilience tracks attempts, classifies outcomes
  and checks repetition safety. `p-timeout` and `opossum` give the work no abort signal here, and
  `opossum` always includes a circuit breaker.
- `hand-written` is the least code that does the job, as a lower bound.
- `recovery` runs 1,000 operations at once, because one alone would mostly measure its 1 ms timers.
  Its time per operation is throughput, not latency.
- Results from different machines or Node.js versions are not comparable.
