# Treat an err as a failure in a pipeline

`@resiliencejs/neverthrow` runs pipelines over work that returns a `Result`. Policies receive the value inside an `ok`, and an `err` reaches them as a failure with a `ResultError`. Developers can then use every policy as they would with work that throws: a fallback recovers, a repeat or poll stops and aggregation collects the errors. The result is wrapped again once the pipeline has finished.

Optional integrations can depend on third-party libraries, as [runtime and infrastructure adapters](0002-portable-core.md) already can. Each has its own package with the library as a peer dependency, so core and its consumers never install it.

## Considered options

- **Leave an `err` as a successful value and classify it as retryable.** This needs no error type, but only retry reads the classification. A fallback would ignore the `err`, a repeat would continue past it and aggregation would find no error to collect.
- **Use the last outcome that a retry saw as the last `err`.** A [timeout that ends a retry](0029-replace-the-error-of-a-timeout-that-ends-repetition.md) carries it, but an attempt timeout after an `err` would replace it. The package records the last `err` itself and ignores any from an abandoned attempt.

## Consequences

A fallback also replaces an `err` that is a final answer, such as "not found", unless its `when` predicate excludes it. `ResultError` is public so that predicates can do so.

Retry and poll report running out of calls, and retry reports suppressing one, only as lifecycle events. The package depends on those events and on the kernel's record of which policy supplied an outcome.
