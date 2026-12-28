# Model synchronization protocols in TLA+

An interruption can arrive after a semaphore grants a permit but before the acquisition promise fulfills. A semaphore that forgets to take the grant back loses that capacity for good. Ordinary tests rarely land in the gap, so we check a bounded model of each synchronization protocol before implementing it.

We write these models in TLA+ and check them with TLC. We compared it with Quint by modeling the same [semaphore](../../models/semaphore/README.md) in both. The two agreed on every property and reached the same number of states within the bounds CI checks, so the choice came down to tooling. Quint also hands its liveness checks to TLC, by way of Apalache, which adds a second large download and hides which invariant failed.

The cost is notation that most TypeScript developers have never seen, and no type checker. Each model includes a type invariant to compensate. The [Quint model](../../models/semaphore/permit.qnt) stays as a frozen snapshot and is not checked in CI.

## Considered options

Measured in December 2026 with TLC 1.7.4 and Quint 0.35.1 on an 8-core Apple silicon laptop.

|                 | TLA+ with TLC                                                          | Quint                                                                                                                                        |
| --------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Safety          | All invariants and step properties checked exhaustively                | The same through `--backend tlc`                                                                                                             |
| Liveness        | Fairness and progress checked directly                                 | The same through `--backend tlc`. The default backend calls its support experimental and, without a terminal, exits 0 having checked nothing |
| Counterexamples | Shortest trace, with the violated invariant or step property named     | The same trace, with action arguments such as `acquire("a", 2)`. Several invariants are reported as one generated `q_inv`                    |
| Reproducibility | One 2 MB jar pinned by checksum                                        | An npm package that downloads Apalache on first use, 200 MB unpacked, outside our lockfile                                                   |
| Readability     | 185 lines of mathematical notation. Step properties read like the rule | 232 lines that resemble TypeScript. Limits on `next()` made us restate arrival order                                                         |
| Onboarding      | Unfamiliar syntax, extensive books and examples                        | Easier start, with a type checker and a simulator that found the lost grant in under a second                                                |
| Speed           | About 2 s per passing configuration                                    | About 4.6 s for the same configuration                                                                                                       |
| Maintenance     | The language and TLC rarely change. TLC 1.7.4 dates from 2024          | Frequent releases, and three tools whose versions must agree                                                                                 |

Quint is the better choice if contributors struggle to read the models. Its TLA+ foundation would let us move one protocol at a time.
