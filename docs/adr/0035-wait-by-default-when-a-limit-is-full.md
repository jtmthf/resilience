# Wait by default when a limit is full

Agreed on 2027-01-01 and not implemented yet. [The spec](https://github.com/jtmthf/resilience/issues/296) covers the whole API.

A call that finds a concurrency or rate limit full waits for its turn. A service that must protect its memory sets how many calls may wait, and further calls are refused. Zero refuses at once. An enclosing timeout bounds the wait, because waiting counts towards it.

The same function limits one batch job and a whole service, so it cannot have a different default for each. Retry never repeats a refusal, since the work did not run and the limit is still likely to be full.

## Considered options

- **Waiting for standalone limits and refusing inside policies.** We planned this while the two had separate entry points.
- **Refusing by default.** The simplest use, running a list of jobs a few at a time, would then fail without extra options.

## Consequences

Without a timeout or a bound on waiting calls, an overloaded service can queue without limit.
