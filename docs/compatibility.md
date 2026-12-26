# Compatibility baseline

Package tests exercise the shared behavior of the production packages. The private [`@fixture/compat`](../fixtures/compat/package.json) package owns the cross-host runs. It catches built JavaScript or declarations that break on a supported host or compiler even though the source tests pass. A separate consumer installs local tarballs in a clean directory to verify the published interfaces.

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

CI runs the portable suites and the packed consumer on the minimum Node.js, Bun and Deno versions above. The workspace verification job runs on Node.js 26.15.1 and checks built declarations with both TypeScript versions. `pnpm verify:consumer` asserts that the executable and compiler versions meet the documented minimums.

## Choosing a test

Run `pnpm test` for the local Node.js suite. Run `pnpm test:portable` to build workspace dependencies and test production packages on the five hosts. The same files run directly from the workspace on every applicable host.

| File under `packages/*/tests/` or `fixtures/compat/tests/` | Hosts                                        | Imports                                                    |
| ---------------------------------------------------------- | -------------------------------------------- | ---------------------------------------------------------- |
| `*.portable.test.ts`                                       | Node.js, Chromium, workerd, Bun, Deno        | `describe`, `it` and `expect` from `@fixture/test-runner`  |
| `*.vitest.test.ts`                                         | Node.js, Chromium, workerd                   | `vitest` for mocks, spies or fake timers                   |
| `*.node.test.ts`                                           | Node.js                                      | `vitest` for Node-specific checks such as signal retention |
| `types.test.ts`                                            | Workspace TypeScript and local Node.js suite | `vitest` for type assertions                               |

Start with a portable test. Examples include the [deadline properties](../packages/time/tests/deadline.property.portable.test.ts), [seeded reference vectors](../packages/schedule/tests/seeded-random.portable.test.ts) and [scope stress test](../packages/cancellation/tests/with-scope.portable.test.ts). Keep host-specific assertions in separate files so all other cases still run on every host.

The compat package also runs the [deterministic execution scenario](#deterministic-execution) as a portable test, and in isolation as a Node.js test. It declares every public package as a dependency, so Turbo builds them all first. Add a new public package to its dependencies.

[Vitest projects](../fixtures/compat/hosts/vitest.ts) run on Node.js, Playwright Chromium and Cloudflare's local workerd. The [private runner fixture](../fixtures/test-runner/package.json) selects the test interface by package export condition. Bun uses `bun:test`. Deno uses `Deno.test` with Jest's standalone `expect` and a small adapter for grouping and table tests. Use synchronous describe blocks and scalar or tuple rows with `it.each`. Deno resolves the workspace's .js specifiers to .ts through sloppy imports. The workspace typecheck checks these files once against the Vitest interface.

## Packed smoke tests

`pnpm verify:consumer` packs every package listed in the [verifier](../scripts/verify-packed-consumer.mjs), checks public exports and their targets, rejects unexpected files and runtime dependencies, then installs offline. The private beta fixture exercises rewriting a workspace dependency on alpha. The cancellation and schedule smoke tests consume a deadline and a Duration from their installed time peer.

Node verifies resolution stays inside the consumer and rejects private subpaths. It also loads a second installed copy of the time, cancellation and execution packages to verify that guards and the kernel recognize errors from another copy. All five hosts load installed code and check native capabilities, including signal composition, untransformed `using` syntax and Temporal availability. Chromium loads native modules through a Playwright route and an import map. The Workers harness bundles for ESNext and runs inside Miniflare. These checks catch packaging and syntax issues that a source test transformed by a test runner can miss.

The packed consumer also runs its own copy of the deterministic execution scenario, including the isolated run, against the installed packages.

## Deterministic execution

All five hosts run the [deterministic execution scenario](../fixtures/compat/tests/execution.ts) on built entry points against the same expected nanosecond traces. It replays seeded backoff under concurrent load, checks cancellation and deadline cleanup during virtual sleeps, and exercises combinator order and runaway diagnostics. A [separate Node.js process](../fixtures/compat/tests/isolated.ts) blocks host clocks, timers and randomness before importing the scenario, so access during import fails too. It checks the same expected outcomes, including interleaved Schedule drivers and a fresh seeded replay. The scenario also replays the [execution kernel](../fixtures/compat/tests/kernel.ts) through nested pipelines. The expected traces cover a narrowed deadline, a safe repetition, a refused one, attempts that settle late, cancellation, a fallback and cleanup. Sixty-five replays with the same inputs must match them exactly.

Run `pnpm check` for the package properties and seeded reference vectors alongside these checks.

## ECMAScript feature decisions

Each feature is evaluated independently against the four portable-core checks:

| Feature                      | Stage 4                                         | Minimum host behavior                                                                                                            | Minimum compiler declarations                                                    | Cross-runtime verification                                                                                                                       | Launch decision |
| ---------------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------- |
| Temporal                     | Stage 4 (finished proposal; expected in ES2027) | **Fails:** Node.js 24.24.0 has no global `Temporal`; Bun 1.5.0, Deno 2.9.9, Chromium 161 and `workerd` 1.20261216.1 implement it | Passes: TypeScript 7.0.2 declares `Temporal` in `ESNext.Temporal`                | Progressive: hosts with Temporal match on conversions; Node.js 24 imports and runs ordinary behavior without Temporal                            | **Optional**    |
| Explicit resource management | Stage 4 (finished proposal; expected in ES2027) | Passes: every minimum host supports `Symbol.dispose`, `DisposableStack` and `using`                                              | Passes: TypeScript 7.0.2 declares `ESNext.Disposable` and `using` syntax support | Passes: both the direct disposal hook and `using` for normal and throwing scopes match across all five host families                             | **Mandatory**   |
| `Promise.withResolvers`      | Stage 4 (finished proposal; included in ES2024) | Passes: Node.js 24.24.0, Bun 1.5.0, Deno 2.9.9, Chromium 161 and `workerd` 1.20261216.1 implement it                             | Passes: TypeScript 7.0.2 declares it in `ES2024.Promise`                         | Passes: the execution suites and packed smoke test use it for attempt completion and quiescence, with the same results on all five host families | **Mandatory**   |

**Temporal is optional at launch.** `@resilience/time` defines `fromTemporal()` and `toTemporal()` on Duration and wall-clock instants. Conditional types allow calls only when Temporal declarations are available. The fixture models the same shape with `fromTemporalDuration`, `fromTemporalInstant` and `toTemporal()` methods. Monotonic instants have no Temporal conversion. Consumers without Temporal declarations can import the values and perform ordinary Duration arithmetic; conversions check global availability at runtime and throw when Temporal is absent. The portable suite verifies round trips and rejects invalid inputs on hosts with Temporal. The packed smoke test requires Temporal on Bun, Deno, Chromium and workerd, and verifies conversion fails on Node.js 24.

**Explicit resource management is mandatory at launch.** Scopes expose a `dispose()` method and the `Symbol.dispose` hook delegates to it. The packed consumer verifies direct hook invocation and `using` consumption separately.

**`Promise.withResolvers` is mandatory at launch.** The execution package uses it internally, so its source is compiled with `ES2024.Promise`. Its public declarations do not mention it, so ES-only consumers can keep `lib: ["ES2022"]`.

The decisions about Temporal and explicit resource management are recorded in [ADR 0006](adr/0006-launch-capability-baseline.md).

## Declaration type checks

The compat package's `typecheck` task checks built declarations with `skipLibCheck: false` in three consumer configurations, each run with TypeScript 7.0.2 and 7.1.2. The packed consumer repeats the same checks on installed declarations.

- `fixtures/compat/declarations/es-only` uses `lib: ["ES2022"]` and `types: []`, and imports only the host-independent public entry points. It also checks exact pipeline inference. This proves an ES-only consumer can import core values without adopting host ambient types.
- `fixtures/compat/declarations/host` uses `DOM` plus `ESNext.Disposable` without Temporal declarations, imports the host-typed entry point, performs ordinary Duration arithmetic, consumes a disposable through `using` and asserts that Temporal conversion calls are rejected at compile time on Duration, wall-clock instants and monotonic instants. This proves optional Temporal declarations are not required to use the core values.
- `fixtures/compat/declarations/capabilities` includes `ES2024.Promise`, `ESNext.Disposable` and `ESNext.Temporal`, checks the conversion round-trip types and asserts that all three features have declarations in the minimum compiler. This verifies the compiler half of the feature evaluation independently of runtime availability.

Add examples here only for behavior that depends on the built declarations, compiler version or ambient libraries. Keep ordinary rejected usage cases in package type tests.
