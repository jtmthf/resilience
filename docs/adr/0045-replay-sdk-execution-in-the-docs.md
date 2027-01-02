# Replay SDK execution in the docs

A timeout can end a wait while the work keeps running. A diagram that calculates its own sequence of attempts could miss a late success or teach a rule that the SDK has since changed.

Run each supported scenario through the public SDK with a controlled workload, a test clock and reproducible random inputs. Record the events once per configuration. The timeline, its text equivalent and the tests use that same record. Scrubbing back through a timeline never calls the work again.

## Consequences

The playground accepts structured settings and renders the corresponding TypeScript. Readers can share a scenario and compare two policies against the same workload. Supporting a new control requires a scenario that exercises it, and the playground cannot run arbitrary TypeScript.
