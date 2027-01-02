# Protocol models

Each directory holds a bounded [TLA+](https://lamport.azurewebsites.net/tla/tla.html) model of one synchronization protocol, written before the implementation. [ADR 0028](../docs/adr/0028-model-synchronization-protocols-in-tla.md) records why we chose TLA+. The models are never published.

| Protocol                                   | Used by                                                                                                                                                                                                                                 |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Semaphore](semaphore/README.md)           | Permits, semaphores, the mutex and the read-write lock                                                                                                                                                                                  |
| [Resource pool](pool/README.md)            | `ResourcePool`. Leases, slot accounting, creation, validation, handoff, quarantine, reconciliation and closure                                                                                                                          |
| [Automatic-reset signal](signal/README.md) | `AsyncSignal` with `autoReset`. Specializes the semaphore's handoff                                                                                                                                                                     |
| [Countdown latch](latch/README.md)         | `CountdownLatch`                                                                                                                                                                                                                        |
| [Barrier](barrier/README.md)               | `Barrier`                                                                                                                                                                                                                               |
| [Keyed semaphore](keyed/README.md)         | `KeyedSemaphore` and `KeyedMutex`. Adds reclaimed and replaced keys to the semaphore's handoff                                                                                                                                          |
| [Singleflight](flight/README.md)           | `Singleflight`. Adds shared waits and abandoned work to a map of keys                                                                                                                                                                   |
| [FIFO queue](queue/README.md)              | `Queue` in `@resiliencejs/admission`. Adds buffered items, bounds, closure, disposal, overflow strategies, queue order, custom scheduling, fair turns, expiration and readiness to the signal's handoff, and a handoff without a buffer |
| [Gate](gate/README.md)                     | `Gate` in `@resiliencejs/admission`. Adds limits on waiting, refusals and requests that look again before they wait to the semaphore's handoff                                                                                          |
| [Drain](drain/README.md)                   | `DrainController` in `@resiliencejs/admission`. Participants, reversible cycles and their observers, closure                                                                                                                            |
| [Shutdown](shutdown/README.md)             | `Shutdown` in `@resiliencejs/admission`. Ordered stages, two budgets, shared reports and work that outlives them                                                                                                                        |
| [Task group](group/README.md)              | Child registration, cancellation and joining                                                                                                                                                                                            |

## Checking the models

Install [mise](https://mise.jdx.dev) and run from the workspace root. The first run installs [TLX](https://github.com/tlaplus-x/tlx) at the version and checksum pinned in [`mise.toml`](../mise.toml). We pin binaries for Apple silicon and Linux with glibc on x64 and arm64.

```sh
pnpm check:models
```

This runs every configuration, including `*.large.cfg`, just as [CI](../.github/workflows/models.yml) does. Four single-worker checks run at a time. The large checks then run one at a time with all available cores. CI splits the configurations between several jobs. Repeat one with `pnpm check:models --shard 1/3`. Name one or more configurations to see the full output, including any counterexample.

```sh
pnpm check:models models/semaphore/Permit.lose-grant.cfg
```

### Verifying a result with TLC

Use TLC as the reference checker to investigate a disagreement or check a model on a platform without a pinned TLX binary. Mise installs the pinned Java and TLC versions on first use.

```sh
pnpm check:models:tlc
pnpm check:models:tlc models/semaphore/Permit.large.cfg
```

The TLC command skips large configurations unless you name them. Compare the verdict and the property that failed first. TLX can reduce the state space, and parallel searches can report different depths. See the [large-model benchmark](../docs/research/large-model-benchmarks.md) for the comparison that led us to use TLX in CI.

## Adding a model

1. Write `<Module>.tla` in a directory for the protocol. Treat each action as one synchronous turn and state the fairness assumptions beside the specification.
2. Add `<Module>.cfg` and variants named `<Module>.<case>.cfg`. The part before the first dot selects the module.
3. Break each critical rule in its own configuration. Start that file with `\* Expect: violation` and check only the property that must fail. The command fails if the checker finds no violation.
4. In the directory's README, record the bounds and map each transition to the implementation and its tests.
