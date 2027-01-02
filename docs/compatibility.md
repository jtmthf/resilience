# Compatibility baseline

Compatibility checks run entirely from the workspace. Package tests exercise the shared behavior of the production packages. The private [`@fixture/compat`](../fixtures/compat/package.json) package owns the cross-host runs, the host capability probes and the declaration checks. They consume built entry points and catch JavaScript or declarations that break on a supported host or compiler even though the source tests pass. Packaging metadata is checked during builds by tsdown and publint and during `pnpm check` by knip.

## Support matrix

| Runtime family | Representative host                            | Minimum supported version                                                   |
| -------------- | ---------------------------------------------- | --------------------------------------------------------------------------- |
| Node.js        | Node.js                                        | 24.24.0 (Krypton maintenance LTS; the current workspace version is 26.15.1) |
| Bun            | Bun                                            | 1.5.0                                                                       |
| Deno           | Deno                                           | 2.9.9 (V8 15.8)                                                             |
| Browser        | Chromium via Playwright                        | Chromium 161.0.8219.4 with Playwright 1.66.1                                |
| Edge           | Cloudflare Workers via `workerd` and Miniflare | `workerd` 1.20261216.1 with Miniflare 5.20261216.0                          |
| TypeScript     | TypeScript compiler                            | 7.0.2 (workspace toolchain: 7.1.2)                                          |

We support the current Node.js LTS line and the preceding LTS line while it remains in support. Node.js 24 is the oldest line with at least a year of support remaining; Bun and Deno have no LTS lines, so the current stable release is the minimum. Browsers and edge runtimes are tested through the representative hosts pinned by the workspace catalog. TypeScript has no LTS policy, so the current and previous minor releases are checked.

CI runs the portable suites on the minimum Node.js, Bun and Deno versions above. Bun and Deno minimums come from [`mise.toml`](../mise.toml), which CI reads. The workspace verification job runs on Node.js 26.15.1 and checks built declarations with both TypeScript versions. Runtime minimum-version assertions are not made at test time.

## ECMAScript baseline

All published packages compile, emit and type-check against **ES2024**. Consumers should set `target` to `ES2024` (or newer) and include `ES2024` in `lib` for their own code and the package declarations. Both supported TypeScript versions check this baseline.

Host-independent imports need only `lib: ["ES2024"]` and `types: []`; they do not require `DOM`. Explicit resource management remains in `ESNext.Disposable`, and Temporal conversions remain optional behind `ESNext.Temporal`. Add those libraries when the consuming code uses disposal or Temporal APIs.

## Choosing a test

Run `pnpm test` for the local Node.js suite. Run `pnpm check:compat` to build workspace dependencies and test production packages on the five hosts. The same files run directly from the workspace on every applicable host.

| File under `packages/*/tests/` or `fixtures/compat/tests/` | Hosts                                        | Imports                                                    |
| ---------------------------------------------------------- | -------------------------------------------- | ---------------------------------------------------------- |
| `*.portable.test.ts`                                       | Node.js, Chromium, workerd, Bun, Deno        | `describe`, `it` and `expect` from `@fixture/test-runner`  |
| `*.vitest.test.ts`                                         | Node.js, Chromium, workerd                   | `vitest` for mocks, spies or fake timers                   |
| `*.node.test.ts`                                           | Node.js                                      | `vitest` for Node-specific checks such as signal retention |
| `*types.test.ts`                                           | Workspace TypeScript and local Node.js suite | `vitest` for type assertions                               |

Start with a portable test. Examples include the [deadline properties](../packages/time/tests/deadline.property.portable.test.ts), [seeded reference vectors](../packages/schedule/tests/seeded-random.portable.test.ts) and [scope stress test](../packages/cancellation/tests/with-scope.portable.test.ts). Keep host-specific assertions in separate files so all other cases still run on every host. Portable files share globals with each other on Bun and workerd, so a test that replaces one must restore it before it ends. Use a Vitest file if the replacement would break the test runner, such as a clock that throws.

Tests have 30 seconds each, because a busy machine can slow any of them down by more than ten times. The `compat (vitest)` job in CI has a machine to itself and allows five, so it is where a slow test fails. Make such a test faster, or give it its own timeout with a comment that explains why it must be slow.

The compat package also runs the [host capability probes](#host-capability-probes) and the [deterministic execution scenario](#deterministic-execution) as portable tests. It runs the [`@resiliencejs/core`](../fixtures/compat/tests/core-example.ts), [outstanding work](../fixtures/compat/tests/outstanding-example.ts), [repeat](../fixtures/compat/tests/repeat-example.ts), [poll](../fixtures/compat/tests/poll-example.ts), [time limit](../fixtures/compat/tests/time-limit-example.ts), [retry in a list](../fixtures/compat/tests/retry-list-example.ts), [fallback](../fixtures/compat/tests/fallback-example.ts), [conditional](../fixtures/compat/tests/conditional-example.ts), [deferred](../fixtures/compat/tests/deferred-example.ts), [asynchronous signal](../fixtures/compat/tests/async-signal-example.ts), [automatic reset](../fixtures/compat/tests/auto-reset-example.ts), [countdown latch](../fixtures/compat/tests/countdown-latch-example.ts), [barrier](../fixtures/compat/tests/barrier-example.ts), [queue](../fixtures/compat/tests/queue-example.ts), [bounded queue](../fixtures/compat/tests/bounded-queue-example.ts), [rendezvous queue](../fixtures/compat/tests/rendezvous-example.ts), [queue overflow](../fixtures/compat/tests/overflow-example.ts), [queue order](../fixtures/compat/tests/order-example.ts), [priority aging](../fixtures/compat/tests/aging-example.ts), [custom scheduling](../fixtures/compat/tests/schedule-example.ts), [fair sharing](../fixtures/compat/tests/fair-example.ts), [queue expiration](../fixtures/compat/tests/expiration-example.ts), [queue backpressure](../fixtures/compat/tests/backpressure-example.ts), [combined queue features](../fixtures/compat/tests/composed-queue-example.ts), [admission gate](../fixtures/compat/tests/gate-example.ts), [draining](../fixtures/compat/tests/drain-example.ts), [graceful shutdown](../fixtures/compat/tests/shutdown-example.ts), [weighted semaphore](../fixtures/compat/tests/weighted-semaphore-example.ts), [mutex](../fixtures/compat/tests/mutex-example.ts), [read-write lock](../fixtures/compat/tests/read-write-lock-example.ts), [keyed mutex](../fixtures/compat/tests/keyed-mutex-example.ts), [keyed semaphore](../fixtures/compat/tests/keyed-semaphore-example.ts), [task group](../fixtures/compat/tests/task-group-example.ts), [task group failure](../fixtures/compat/tests/task-group-failures-example.ts), [tracked operation](../fixtures/compat/tests/task-group-handles-example.ts), [singleflight](../fixtures/compat/tests/singleflight-example.ts), [resource pool](../fixtures/compat/tests/resource-pool-example.ts), [pool acquisition](../fixtures/compat/tests/resource-pool-acquisition-example.ts), [pool validation](../fixtures/compat/tests/resource-pool-validation-example.ts), [pool shutdown](../fixtures/compat/tests/resource-pool-shutdown-example.ts) and [neverthrow](../fixtures/compat/tests/neverthrow-example.ts) examples through the built packages and checks that core shares its runtime values with the packages that define them. The execution scenario also runs in isolation as a Node.js test. The compat package declares every public package as a dependency, so Turbo builds them all first. A test fails when a public package is missing. [Another](../fixtures/compat/tests/bundle-size.node.test.ts) bundles each public export on its own and fails when one exceeds its size limit or has none.

[Vitest projects](../fixtures/compat/hosts/vitest.ts) run on Node.js, Playwright Chromium and Cloudflare's local workerd. The [private runner fixture](../fixtures/test-runner/package.json) selects the test interface by package export condition. Bun uses `bun:test`. Deno uses `Deno.test` with Jest's standalone `expect` and a small adapter for grouping and table tests. Use synchronous describe blocks and scalar or tuple rows with `it.each`. Deno resolves the workspace's .js specifiers to .ts through sloppy imports. The workspace typecheck checks these files once against the Vitest interface.

## Host capability probes

The [host capability probes](../fixtures/compat/tests/capabilities.portable.test.ts) run on all five hosts. They check the capabilities the launch decisions rely on:

- Native signal composition through `AbortSignal.any`, including first-reason preservation, falsy reasons and pre-aborted inputs.
- Explicit resource management through the `Symbol.dispose` hook and through `using` in normal and throwing scopes.
- ES2024 `Promise.withResolvers` availability.
- Monotonic `performance.now()` and host timers.
- Temporal availability and conversions. Bun, Deno, Chromium and workerd implement Temporal, while Node.js 24 does not; hosts with Temporal round-trip values and hosts without it reject conversions at runtime.

## Packed installation

`pnpm check` ends with a clean npm installation of all nine local tarballs. Run
`pnpm check:pack` separately to build and repeat this check. The temporary project
uses an empty npm cache in offline mode so a registry package cannot mask a missing dependency.
The neverthrow peer is packed from the workspace's installed copy.
It checks the dependency tree, license and README files, imports every exported entry point,
rejects direct imports of dist/index.js, runs the root README example and compiles all three
declaration fixtures with the workspace compiler.

The five-host suite still uses workspace builds. The installation check does not cover
native browser module resolution, duplicate installations or the minimum compiler.
Source-level copy tests and both workspace compiler checks remain.

## Deterministic execution

All five hosts run the [deterministic execution scenario](../fixtures/compat/tests/execution.ts) on built entry points against the same expected nanosecond traces. It replays seeded backoff under concurrent load, checks cancellation and deadline cleanup during virtual sleeps, and exercises combinator order and runaway diagnostics. A [separate Node.js process](../fixtures/compat/tests/isolated.ts) blocks host clocks, timers and randomness before importing the scenario, so access during import fails too. It checks the same expected outcomes, including interleaved Schedule drivers and a fresh seeded replay. The scenario also replays the [execution kernel](../fixtures/compat/tests/kernel.ts) through nested pipelines. The expected traces cover a timeout run directly and on each attempt, a safe repetition, a refused one, attempts that settle late, cancellation, a fallback and cleanup. Sixty-five replays with the same inputs must match them exactly.

Run `pnpm check` for the package properties and seeded reference vectors alongside these checks.

## ECMAScript feature decisions

Each feature is evaluated independently against the four portable-core checks:

| Feature                      | Stage 4                                         | Minimum host behavior                                                                                                            | Minimum compiler declarations                                                    | Cross-runtime verification                                                                                                                     | Launch decision |
| ---------------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| Temporal                     | Stage 4 (finished proposal; expected in ES2027) | **Fails:** Node.js 24.24.0 has no global `Temporal`; Bun 1.5.0, Deno 2.9.9, Chromium 161 and `workerd` 1.20261216.1 implement it | Passes: TypeScript 7.0.2 declares `Temporal` in `ESNext.Temporal`                | Progressive: hosts with Temporal match on conversions; Node.js 24 imports and runs ordinary behavior without Temporal                          | **Optional**    |
| Explicit resource management | Stage 4 (finished proposal; expected in ES2027) | Passes: every minimum host supports `Symbol.dispose`, `DisposableStack` and `using`                                              | Passes: TypeScript 7.0.2 declares `ESNext.Disposable` and `using` syntax support | Passes: both the direct disposal hook and `using` for normal and throwing scopes match across all five host families                           | **Mandatory**   |
| `Promise.withResolvers`      | Stage 4 (finished proposal; included in ES2024) | Passes: Node.js 24.24.0, Bun 1.5.0, Deno 2.9.9, Chromium 161 and `workerd` 1.20261216.1 implement it                             | Passes: TypeScript 7.0.2 declares it in `ES2024`                                 | Passes: the execution suites use it for attempt completion and quiescence, and the host capability probe confirms it on all five host families | **Mandatory**   |

**Temporal is optional at launch.** `@resiliencejs/time` defines `fromTemporal()` and `toTemporal()` on Duration and wall-clock instants. Conditional types allow calls only when Temporal declarations are available. The fixture models the same shape with `fromTemporalDuration`, `fromTemporalInstant` and `toTemporal()` methods. Monotonic instants have no Temporal conversion. Consumers without Temporal declarations can import the values and perform ordinary Duration arithmetic; conversions check global availability at runtime and throw when Temporal is absent. The portable suite verifies round trips and rejects invalid inputs on hosts with Temporal. The host capability probe requires Temporal on Bun, Deno, Chromium and workerd, and verifies conversion fails on Node.js 24.

**Explicit resource management is mandatory at launch.** Scopes expose a `dispose()` method and the `Symbol.dispose` hook delegates to it. The host capability probe verifies direct hook invocation and `using` consumption in normal and throwing scopes separately.

**`Promise.withResolvers` is mandatory at launch.** All packages compile against the ES2024 library, and the execution package uses it internally for attempt completion and quiescence. Its public declarations do not mention it, but consumers follow the same ES2024 library baseline. The host capability probe and execution suites confirm it is available on all five hosts.

The decisions about Temporal and explicit resource management are recorded in [ADR 0006](adr/0006-launch-capability-baseline.md).

## Declaration type checks

The compat package's `typecheck` task checks built declarations with `skipLibCheck: false` in three consumer configurations, each run with TypeScript 7.0.2 and 7.1.2.

- `fixtures/compat/declarations/es-only` uses `lib: ["ES2024"]` and `types: []`, and imports only the host-independent public entry points. It also checks exact pipeline inference. It checks that values from `@resiliencejs/core` and direct imports can be mixed. This proves an ES-only consumer can import core values without adopting host ambient types.
- `fixtures/compat/declarations/host` uses `ES2024` plus `DOM` and `ESNext.Disposable` without Temporal declarations, imports the host-typed entry point, performs ordinary Duration arithmetic, consumes a disposable through `using` and asserts that Temporal conversion calls are rejected at compile time on Duration, wall-clock instants and monotonic instants. This proves optional Temporal declarations are not required to use the core values.
- `fixtures/compat/declarations/capabilities` includes `ES2024`, `ESNext.Disposable` and `ESNext.Temporal`, checks the conversion round-trip types and asserts that the ES2024, disposal and Temporal declarations exist in the minimum compiler. This verifies the compiler half of the feature evaluation independently of runtime availability.

Add examples here only for behavior that depends on the built declarations, compiler version or ambient libraries. Keep ordinary rejected usage cases in package type tests.
