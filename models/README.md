# Protocol models

Each directory holds a bounded [TLA+](https://lamport.azurewebsites.net/tla/tla.html) model of one synchronization protocol, written before the implementation. [ADR 0028](../docs/adr/0028-model-synchronization-protocols-in-tla.md) records why we chose TLA+. The models are never published.

| Protocol                                   | Used by                                                                                                                                         |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| [Semaphore](semaphore/README.md)           | Permits, semaphores, the mutex and the read-write lock                                                                                          |
| [Resource pool](pool/README.md)            | `ResourcePool`. Leases, slot accounting, creation, validation, handoff, quarantine, reconciliation and closure                                  |
| [Automatic-reset signal](signal/README.md) | `AsyncSignal` with `autoReset`. Specializes the semaphore's handoff                                                                             |
| [Countdown latch](latch/README.md)         | `CountdownLatch`                                                                                                                                |
| [Barrier](barrier/README.md)               | `Barrier`                                                                                                                                       |
| [Keyed semaphore](keyed/README.md)         | `KeyedSemaphore` and `KeyedMutex`. Adds reclaimed and replaced keys to the semaphore's handoff                                                  |
| [Singleflight](flight/README.md)           | `Singleflight`. Adds shared waits and abandoned work to a map of keys                                                                           |
| [FIFO queue](queue/README.md)              | `Queue` in `@resiliencejs/admission`. Adds buffered items, bounds, closure and disposal to the signal's handoff, and a handoff without a buffer |
| [Task group](group/README.md)              | Child registration, cancellation and joining                                                                                                    |

## Checking the models

Install [mise](https://mise.jdx.dev). It downloads the Java and TLC versions pinned in [`mise.toml`](../mise.toml) on first use. Run from the workspace root.

```sh
pnpm check:models
```

This takes a few minutes. [CI](../.github/workflows/models.yml) runs it when the models, `@resiliencejs/admission` or `@resiliencejs/sync` change. Name a configuration to see TLC's full output, including any counterexample.

```sh
pnpm check:models models/semaphore/Permit.lose-grant.cfg
```

Files named `*.large.cfg` explore more states. They run only when named.

## Adding a model

1. Write `<Module>.tla` in a directory for the protocol. Treat each action as one synchronous turn and state the fairness assumptions beside the specification.
2. Add `<Module>.cfg` and variants named `<Module>.<case>.cfg`. The part before the first dot selects the module.
3. Break each critical rule in its own configuration. Start that file with `\* Expect: violation` and check only the property that must fail. The command fails if TLC finds no violation.
4. In the directory's README, record the bounds and map each transition to the implementation and its tests.
