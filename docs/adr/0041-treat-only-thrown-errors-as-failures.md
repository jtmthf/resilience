# Treat only thrown errors as failures

Agreed on 2027-01-01. `retry` in `@resiliencejs/policies/next` follows it so far. [The spec](https://github.com/jtmthf/resilience/issues/296) covers the whole API.

Work fails by throwing. Retry, circuit breakers and fallback receive the error and never look at results. `shouldRetry` therefore takes only an error.

Work that signals failure in another way goes through an adapter that throws. [The neverthrow package](0030-treat-an-err-as-a-failure-in-a-pipeline.md) already does this for a `Result`, and a fetch adapter will do it for a response. What a status or `Retry-After` means lives in a separate HTTP package that does not depend on any client.

Waiting for a result, such as a finished job, is not a failure. That is what polling is for.

## Considered options

- **Filters for results as well as errors**, as in Cockatiel. Each piece would need the same filter, and a circuit breaker without it counts a returned 503 as a success. A policy is also built before it sees the work, so its filters could only know the result's type if the caller wrote it.

## Consequences

`fetch` does not throw on a 503, so calling it directly takes one extra line or the adapter.
