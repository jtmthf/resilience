# Build policies as one ordered list

Agreed on 2027-01-01. `@resiliencejs/policies/next` has the list, `timeout`, `retry` and `custom` so far. [The spec](https://github.com/jtmthf/resilience/issues/296) covers the whole API.

`policy(timeout('10s'), retry({ retries: 2 }), concurrency(50))` lists its pieces from the outermost to the innermost. A piece is itself a policy, so each works alone and a policy can contain policies. All of them have the same two methods: `run` calls the work now, and `wrap` returns a function that calls it each time.

A piece that holds state is that state. Every policy that contains the same `concurrency(50)` or circuit breaker shares it, and a second `concurrency(50)` is separate. To give one function a shorter time limit, put the shared policy inside another: `policy(stripe, timeout('2s')).wrap(load)`.

Work receives its context first, then the caller's inputs, as in `({ signal }, id) => ...`.

Options have defaults wherever we can choose a sensible one. `circuitBreaker()` works as it is, while `timeout` and `concurrency` need a value that only the application knows.

Every built-in choice can be replaced with the application's own. When a circuit opens, for example, is a strategy passed to the breaker, as in `circuitBreaker(consecutiveFailures(5))`, and not a closed set of options. A strategy is a function that creates fresh state, so two breakers given the same one do not share it by accident. Below that, `custom` adds a whole step to the list.

`retries` counts the calls after the first. It means this in every library we tried that uses the word, while `maxAttempts: 3` allows three calls in one library and four in Cockatiel.

## Considered options

- **Functions that wrap functions**, as in `retry(timeout(load, '5s'), { attempts: 3 })`. We agreed on this first. It needs overloads or a second function for each piece, and sharing a pipeline needs type parameters.
- **One object with named options.** It is short, but cannot change the order, hold two limits or take a step of the application's own.
- **Chained calls.** Readers could not tell whether their order mattered.
- **`retry(load)` that runs at once**, beside a `retry()` that returns a piece. One name would have two meanings.
- **`bulkhead` instead of `concurrency`.** Polly has dropped the word, and in Cockatiel it refuses extra calls while ours wait.

## Consequences

Position alone says whether a timeout covers one try or all of them. Fresh readers worked this out from two timeouts, but were less sure of one.
