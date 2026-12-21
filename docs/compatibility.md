# Compatibility baseline

Phase 2 establishes its support matrix and shared host capabilities before production contracts are fixed. The packed-consumer workflow exercises the baseline from published tarballs in a clean consumer directory. The baseline was established on 2026-12-20.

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

CI runs the packed-consumer compatibility job on the minimum Node.js, Bun, Deno and TypeScript versions above. The workspace verification job runs on Node.js 26.15.1 and TypeScript 7.1.2. `pnpm verify:consumer` asserts that the executable and compiler versions meet the documented minimums.

## Shared capability checks

`@fixture/alpha` has two public entry points that mirror the future core/host split:

- `@fixture/alpha` is host-independent and ES-only.
- `@fixture/alpha/compat` uses shared web standards only: native `AbortSignal.any`, `performance.now()`, `setTimeout`/`clearTimeout`, `Symbol.dispose`, `using`, and optional `Temporal`.

Neither fixture declares third-party runtime dependencies. The packed-consumer verifier asserts that the packed `@fixture/alpha`, `@resilience/time`, `@resilience/schedule` and `@resilience/cancellation` manifests have empty `dependencies` objects.

The same packed scenario runs on all five host families and compares their observable results:

- **Native signal composition** uses `AbortSignal.any()` directly. It checks first-to-cancel reason order for already-aborted inputs and live aborts, single abort event delivery, preservation of a falsy reason and the idle non-aborted composition. The sleep check also cancels a pending sleep through a native `AbortSignal`.
- **Monotonic readings** call `performance.now()` before and after awaited host timers and check finite, non-negative, non-decreasing and advancing readings.
- **Timers** check one-shot callback ordering, idempotent cancellation, asynchronous zero-delay settlement, sleep completion, cancellation during sleep and a pre-aborted sleep that starts no timer. The scenario instruments the host timer function to prove the pre-aborted path allocates no timer.
- **Durations** from `@resilience/time` check exact factory, arithmetic and rounding results, decimal reading of numeric quantities and the error types for rejected inputs, so bigint and number handling match on every host.
- **Time readings** from `@resilience/time` distinguish wall-clock and monotonic instants, while `@resilience/time/system` supplies the production clock. The scenario checks monotonic advancement and exact elapsed differences, wall-clock epoch alignment against the host clock, and rejection of readings from independent monotonic timelines.
- **Virtual time** from `@resilience/time/testing` replays one scenario of ordered, nested and cancelled callbacks, sleeps resumed by asynchronous advancement, an aborted sleep, a wall-clock correction and a bounded runaway. The scenario fails if the virtual clock reads `Date.now()` or `performance.now()` or calls `setTimeout`.
- **Randomness** from `@resilience/schedule` checks that production samples stay in `[0, 1)`, while `@resilience/schedule/testing` replays the [published SplitMix64 reference sequences](../packages/schedule/README.md#reference-sequences) exactly. The scenario interleaves independent sources, checks scripted boundary samples, exhaustion and rejected inputs, and fails if a deterministic source calls `Math.random()`.
- **Cancellation scopes** from `@resilience/cancellation` check stable error codes, reason precedence and identity, descendant propagation, sibling isolation, recursive disposal and callback settlement. A stress run settles 1,000 concurrent scopes against one long-lived parent and external signal, and fails if a scope stays active or reads host time or starts a timer. A Node.js check collects garbage and fails if live inputs retain the signals of cancelled or disposed scopes. The `using` scenario also disposes a scope.
- **Resource disposal** checks a scope with a `dispose()` method and an idempotent `Symbol.dispose` hook that delegates to it, invoking the hook directly and then calling `dispose()` again. A separate packed scenario consumes a resource through native `using` syntax for both normal and throwing scopes, so hook support and `using` syntax are verified independently.

The host harnesses keep host setup outside the scenario. Node.js, Bun and Deno execute the same ES module runner from the installed consumer. The browser serves the consumer over local HTTP, generates an import map from the consumer's installed package exports and executes the runner in Chromium through Playwright. The edge host bundles the runner with esbuild without lowering `using`, then executes it in local `workerd` through Miniflare. The browser import map and host harnesses derive package entry points from the installed manifests so production packages can reuse them.

## Temporal and explicit resource management

Each feature is evaluated independently against the four portable-core checks:

| Feature                      | Stage 4                                         | Minimum host behavior                                                                                                            | Minimum compiler declarations                                                    | Cross-runtime verification                                                                                            | Launch decision |
| ---------------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | --------------- |
| Temporal                     | Stage 4 (finished proposal; expected in ES2027) | **Fails:** Node.js 24.24.0 has no global `Temporal`; Bun 1.5.0, Deno 2.9.9, Chromium 161 and `workerd` 1.20261216.1 implement it | Passes: TypeScript 7.0.2 declares `Temporal` in `ESNext.Temporal`                | Progressive: hosts with Temporal match on conversions; Node.js 24 imports and runs ordinary behavior without Temporal | **Optional**    |
| Explicit resource management | Stage 4 (finished proposal; expected in ES2027) | Passes: every minimum host supports `Symbol.dispose`, `DisposableStack` and `using`                                              | Passes: TypeScript 7.0.2 declares `ESNext.Disposable` and `using` syntax support | Passes: both the direct disposal hook and `using` for normal and throwing scopes match across all five host families  | **Mandatory**   |

**Temporal is optional at launch.** `@resilience/time` defines `fromTemporal()` and `toTemporal()` on Duration and wall-clock instants. Conditional types allow calls only when Temporal declarations are available. The fixture models the same shape with `fromTemporalDuration`, `fromTemporalInstant` and `toTemporal()` methods. Monotonic instants have no Temporal conversion. Consumers without Temporal declarations can import the values and perform ordinary Duration arithmetic; conversions check global availability at runtime and throw when Temporal is absent. The packed scenario verifies ordinary arithmetic without Temporal and the exact conversion round trips, native return types, arithmetic and rejection of negative, calendar and out-of-range inputs on hosts that provide it. The verifier requires conversion behavior on Bun, Deno, Chromium and `workerd`, while requiring Node.js 24 to report Temporal unavailable and to reject the conversion at runtime.

**Explicit resource management is mandatory at launch.** Scopes expose a `dispose()` method and the `Symbol.dispose` hook delegates to it. The packed consumer verifies direct hook invocation and `using` consumption separately.

The feature decision is recorded in [ADR 0006](adr/0006-launch-capability-baseline.md).

## Declaration type checks

Packed declarations are checked with `skipLibCheck: false` in two consumer configurations, each run with TypeScript 7.0.2 and 7.1.2:

- `scripts/packed-consumer/tsconfig.es-only.json` uses `lib: ["ES2022"]` and `types: []`, and imports only the host-independent public entry points. This proves an ES-only consumer can import core values without adopting host ambient types.
- `scripts/packed-consumer/tsconfig.host.json` uses `DOM` plus `ESNext.Disposable` without Temporal declarations, imports the host-typed entry point, performs ordinary Duration arithmetic, consumes a disposable through `using` and asserts that Temporal conversion calls are rejected at compile time on Duration, wall-clock instants and monotonic instants. This proves optional Temporal declarations are not required to use the core values.
- `scripts/packed-consumer/tsconfig.capability-declarations.json` includes `ESNext.Disposable` and `ESNext.Temporal`, checks the conversion round-trip types and asserts that both features have declarations in the minimum compiler. This verifies the compiler half of the feature evaluation independently of runtime availability.

The configurations and check files live in `scripts/packed-consumer/` and are reusable by production packages: pack the package into the consumer, add its public imports and rejected-usage cases to the appropriate check file, and rerun `pnpm verify:consumer`. Host harnesses discover installed package exports, so new package entry points do not require host-specific response code.
