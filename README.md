# Resilience

A TypeScript workspace for resilience primitives, composable execution policies and optional platform adapters.

The production package inventory is intentionally empty while Phase 1 establishes the package workflows with disposable fixtures. See [Phase 1](docs/phase-1.md), the [portable core decision](docs/adr/0002-portable-core.md) and the [deferred architecture decision](docs/adr/0001-defer-concrete-architecture.md).

## Prerequisites

- Node.js 26.15.1
- pnpm 12.30.1, pinned through `packageManager` in `package.json`. Node.js 26 no longer bundles Corepack, so install pnpm once with npm:

```sh
node --version
npm install --global pnpm@12.30.1
pnpm --version
```

Confirm that `node --version` reports `v26.15.1` and `pnpm --version` reports `12.30.1`.

## Setup

From a clean checkout:

```sh
pnpm install --frozen-lockfile
git diff --exit-code -- pnpm-lock.yaml
```

The frozen install must succeed without changing `pnpm-lock.yaml` or requiring a production package. The same commands run in GitHub Actions (`.github/workflows/ci.yml`).

## Workspace layout

- Production packages live under `packages/`; none exist yet.
- `fixtures/` holds two disposable, domain-neutral fixtures kept out of the production inventory:
  - `@fixture/alpha` (`fixtures/alpha`) is the prerequisite.
  - `@fixture/beta` (`fixtures/beta`) depends on `@fixture/alpha` through a workspace dependency.
  - Each fixture has a `bench/benchmark.mjs` entry point that measures its built public operation against a control through the shared `fixtures/benchmark-harness.mjs`.
- Neither fixture exposes resilience APIs, declares third-party runtime dependencies or is published (`private: true`).
- Each fixture emits ESM and declarations to `dist/` with tsdown, and declares its only public entry point explicitly in `package.json` `exports`.
- `pnpm-workspace.yaml` declares the workspace packages and the shared `catalog` of tool versions. Packages reference catalog entries with `catalog:` so shared versions stay aligned.
- `pnpm-lock.yaml` is the committed lockfile.
- `.oxlintrc.json` configures type-aware Oxlint and `.oxfmtrc.json` configures Oxfmt.
- `scripts/` contains the fixture workflow, packed consumer scenario, portable host harnesses, quality check and workspace dependency validations.
- `renovate.json` configures Renovate to update workspace dependencies and catalog versions. Validate it with `npx --yes --package renovate renovate-config-validator renovate.json`.
- `docs/` contains the agreed phase scope, architecture decisions and agent documentation.

## Building and type checking fixtures

Turborepo orders tasks through `turbo.json` (`build` and `typecheck` both depend on the prerequisite's `build`) and caches task outputs and logs under `.turbo/cache`.

Select a package with Turborepo's `--filter` flag:

```sh
# Build only the prerequisite; the dependent is skipped.
pnpm exec turbo run build --filter=@fixture/alpha

# Build the dependent and automatically build its prerequisite first.
pnpm exec turbo run build --filter=@fixture/beta

# Build or type-check every workspace package.
pnpm build
pnpm typecheck

# Type-check one package (and build its prerequisite first if needed).
pnpm exec turbo run typecheck --filter=@fixture/beta
```

Delete `fixtures/*/dist` to start from clean outputs. Repeating a build without changing inputs reports cache hits (`FULL TURBO`). Changing a file in `@fixture/alpha` invalidates both `@fixture/alpha` and its dependent `@fixture/beta`; use `--force` to bypass the cache.

Type checking runs `tsc --noEmit` as a separate task from the tsdown build, with strict options in each fixture's `tsconfig.json`. A deliberate type error fails the check even when bundling succeeds.

## Running tests and concurrency stress checks

Each fixture declares `test` and `stress` scripts. Turborepo runs them per package, with `test` and `stress` depending on the prerequisite's build (`^build`):

```sh
# Run all fixture tests.
pnpm test

# Run tests for one fixture only. Selecting @fixture/beta builds @fixture/alpha first.
pnpm exec turbo run test --filter=@fixture/alpha
pnpm exec turbo run test --filter=@fixture/beta

# Run the concurrency stress suites for all fixtures or one fixture.
pnpm stress
pnpm exec turbo run stress --filter=@fixture/beta

# Type-check sources and tests, including expectTypeOf assertions.
pnpm typecheck
```

Test suites live under each fixture's `tests/` directory and run through its `vitest.config.ts`:

- `@fixture/alpha` has unit tests for `joinTokens` (`join-tokens.test.ts`), a fast-check property (`join-tokens.property.test.ts`), type assertions (`types.test.ts`) and a concurrency stress suite (`concurrency.stress.test.ts`).
- `@fixture/beta` has unit tests for `summarizeTokens` (`summarize-tokens.test.ts`), an integration test that consumes `@fixture/alpha` through its public package entry (`alpha-integration.test.ts`), type assertions (`types.test.ts`) and a concurrency stress suite (`concurrency.stress.test.ts`).
- Stress files match `*.stress.test.ts` and are excluded from `pnpm test`; `pnpm stress` runs them through `vitest.stress.config.ts`.

The `test` and `typecheck` tasks include `tests/**` in their Turbo inputs. `pnpm typecheck` runs `tsc --noEmit` over both `src/` and `tests/`, so the `expectTypeOf` assertions and `@ts-expect-error` rejected-usage cases are validated by TypeScript rather than only at runtime. To check a type regression manually, change `joinTokens`'s parameter in `fixtures/alpha/src/index.ts` from `readonly string[]` to `string[]` and run `pnpm exec turbo run typecheck --filter=@fixture/alpha --force`; `tests/types.test.ts` fails. Restore the file and run `pnpm typecheck` again.

### Replaying a failing property

A fast-check failure reports a `seed` and `path`. Replay the reported case with:

```sh
pnpm replay:property --seed <seed> --path "<path>"
```

This runs `fixtures/alpha/tests/join-tokens.property.test.ts` with those values. To reproduce a failure manually, change `const trimmed = token.trim()` to `const trimmed = token` in `fixtures/alpha/src/internal.ts`, run `pnpm exec turbo run test --filter=@fixture/alpha --force`, note the `seed` and `path` from the failure, and pass them to `pnpm replay:property`. Restore the file afterwards and the property passes again.

### Concurrency stress execution

The `stress` task sets `cache: false` in `turbo.json`, so `pnpm stress` and package-filtered stress runs always execute rather than replaying a cached result. Each stress suite launches overlapping asynchronous work across many rounds, checks that every task returns its own expected result and that every task completes, and emits a unique run marker so repeated executions remain observable.

### Verifying the test workflow

```sh
pnpm verify:tests
```

This command checks that package selection runs only the chosen fixture's tests, that the dependent's tests build and consume its prerequisite, that a deliberate property regression reports a seed and path which `pnpm replay:property` reproduces, that a deliberate type regression fails `typecheck` in the type test, and that repeated stress runs execute both fixture suites with distinct run markers. It restores every modified source file and runs in GitHub Actions.

## Benchmarking fixtures

Each fixture declares a `benchmark` script that measures its built public operation against an appropriate control. Turborepo's `benchmark` task depends on the fixture build and sets `cache: false`, so a requested benchmark always executes fresh measurements even when the fixture builds are cache hits.

```sh
# Benchmark every fixture.
pnpm benchmark

# Benchmark one fixture. Selecting @fixture/beta builds @fixture/alpha first.
pnpm exec turbo run benchmark --filter=@fixture/alpha
pnpm exec turbo run benchmark --filter=@fixture/beta
```

Each run prints a `<fixture> benchmark run marker:` line, a short human-readable summary and a single-line JSON report prefixed with `<fixture> benchmark report:`. The report includes:

- `benchmark`: fixture, operation, control, fixed workload tokens and expected results.
- `run`: unique marker, ISO start timestamp and total duration in ms.
- `environment`: Node.js and V8 versions, platform, architecture, OS release, CPU model, CPU count and total memory in bytes.
- `sampling`: warmup iterations, sample count, operations per sample, allocation iterations and event-loop monitor resolution.
- `executionOverhead`: median ms/operation for the operation and control, their difference in ms/operation and as a percentage of the control.
- `throughput`: operations per second for the operation and control.
- `allocations`: estimated retained heap bytes/operation for the operation, control and their overhead.
- `memory`: RSS, heap used, heap total, external memory and peak RSS in bytes.
- `eventLoop`: event-loop utilization percent, active and idle time in ms, and mean, p99 and maximum event-loop delay in ms.
- `units`: explicit unit labels for each measurement family.

`@fixture/alpha` compares `joinTokens` with a no-op control that returns an empty string, so its execution overhead measures the fixture call above the benchmark loop. `@fixture/beta` compares `summarizeTokens` with `joinTokens` imported from `@fixture/alpha`, so its execution overhead isolates the dependent fixture's work above its prerequisite.

### Warmup, workload and sampling

Before timing, both the operation and control are called for 2,000 warmup iterations to allow JIT compilation. The fixed workload is the token list `['  hello ', 'WORLD', '', '  mixed CASE  tokens ', 'final']`, whose expected results are checked before sampling and used to detect dropped work during timing. The timing phase runs 5 samples, alternating operation and control order, with 20,000 calls per sample per function. Each sample is measured as ms/operation, and the report gives the median ms/operation and the throughput derived from that median. Allocation measurement calls each function 2,000 times while retaining results, forces garbage collection twice with `--expose-gc` before and after, and divides the heap-used delta by the call count. Memory figures are snapshots taken after forced garbage collection. Event-loop impact is recorded during the timing phase with `monitorEventLoopDelay` at 1 ms resolution; short yields between samples let the monitor timer observe blocked time. Event-loop utilization is measured with `performance.eventLoopUtilization` across the whole sampling phase.

### Sampling limitations

These are single-process Node.js microbenchmarks on one fixed input, not production workload simulations. Run-to-run variation from JIT compilation, garbage collection, CPU frequency scaling, background load and timer granularity can be significant. The allocation figure is a retained-heap delta estimate after forced garbage collection, not total allocated bytes or transient garbage; it is sensitive to V8 string representation and garbage-collection timing. Event-loop delay has 1 ms timer resolution, includes the short yields between samples, and measures blocking on the benchmark process only. When the operation and control are within measurement noise—as with the small wrapper added by `@fixture/beta`—the reported difference can be negative. The numbers are informational and no numerical regression thresholds are enforced.

### Comparing repeated runs

Compare runs only on a consistent host: use the same machine, Node.js version, power mode and comparable background load, and confirm the environment metadata in the reports matches. Run `pnpm benchmark` or a package-filtered selection repeatedly and compare the reported medians rather than relying on one sample. Builds may be cached, but the `benchmark` task never caches measurements; each request prints a distinct run marker and a fresh report. Do not compare absolute numbers across different hosts or runtimes; rely on the environment metadata recorded in each report.

To verify selection, controls, report completeness and fresh repeated execution:

```sh
pnpm verify:benchmarks
```

This command runs each fixture selection and checks that only the selected benchmark executes, that the report contains every measurement category with units and environment metadata, and that repeated requests execute fresh measurements with distinct run markers while the fixture builds remain cache hits. It runs in GitHub Actions.

## Checking code quality and dependencies

Run the same checks locally and in GitHub Actions:

```sh
pnpm lint
pnpm format:check
pnpm verify:dependencies
```

- `pnpm lint` runs type-aware Oxlint (`oxlint --type-aware .`) using `.oxlintrc.json`. The `oxlint-tsgolint` package supplies type information; correctness rules and `import/no-cycle` are errors. Type-aware rules such as `typescript/no-floating-promises` are checked against each package's `tsconfig.json`.
- `pnpm format:check` checks formatting with Oxfmt using `.oxfmtrc.json`. Run `pnpm format` to rewrite files in place.
- `pnpm verify:dependencies` rejects circular workspace dependencies using the dependencies declared in each workspace package's `package.json`. It discovers workspace packages through pnpm, so it does not hard-code the production package graph.

### Reproducing and fixing failures

`pnpm verify:quality` runs each check before and after the temporary violations below, restores every modified file even if a step fails, and leaves the checkout clean. Reproduce the cases manually as follows.

**Type-aware lint violation.** Add an unawaited promise to a fixture source file, for example in `fixtures/alpha/src/internal.ts`:

```ts
export function startUnawaitedWork(): void {
  Promise.resolve('pending')
}
```

`pnpm lint` fails with `typescript(no-floating-promises)` for that file. Await or return the promise, handle rejection, or mark an intentionally ignored promise with `void`, then run `pnpm lint` again.

**Formatting violation.** Write an unformatted line in a fixture source file, for example `export const badlyFormatted=   'value'` in `fixtures/beta/src/internal.ts`, then run `pnpm format:check`. Oxfmt lists the file and fails. Run `pnpm format` to fix it and confirm with `pnpm format:check`.

**Dependency cycle.** Add a reverse workspace dependency to `fixtures/alpha/package.json`:

```json
"dependencies": {
  "@fixture/beta": "workspace:^"
}
```

`pnpm verify:dependencies` reports `@fixture/alpha -> @fixture/beta -> @fixture/alpha` and fails. Remove the reverse dependency, or invert the dependency so the graph stays acyclic, then run `pnpm verify:dependencies` again; it reports that the graph is acyclic.

## Verifying the fixture workflow

```sh
pnpm verify:fixtures
```

This command checks that selecting the prerequisite skips the dependent, selecting the dependent from clean outputs builds the prerequisite, repeated builds restore cached outputs, changing the prerequisite invalidates affected results, both fixtures type-check, and a deliberate type error fails type checking. It restores any modified source files and runs in GitHub Actions.

## Verifying packed packages in a clean consumer

```sh
pnpm verify:consumer
```

This command builds both fixtures and packs each with `pnpm pack` into a fixed tarball name. It checks that each tarball contains only `package.json`, `dist/index.js` and `dist/index.d.ts`, that packed dependency ranges are usable semver ranges with no `workspace:` or `catalog:` references, and that `@fixture/beta` depends on the packed `@fixture/alpha` version. It then copies the reusable consumer in `scripts/packed-consumer/` to a temporary directory outside the workspace, installs both tarballs offline there, and verifies that no link points into the workspace. From the installed `@fixture/beta`, it confirms that `@fixture/alpha` resolves from the packed installation inside the consumer, executes both public ESM entry points through `runtime.mjs`, and confirms undeclared entry points are inaccessible. TypeScript checks `checks.ts` against the installed declarations and rejects both invalid calls and undeclared entry points. The command runs in GitHub Actions from a clean checkout and removes its temporary directory afterwards.

To reproduce the consumer scenario manually or reuse it on another host or runtime, copy `scripts/packed-consumer/` and install the packed tarballs into it:

```sh
pnpm build
consumer="$(mktemp -d)/consumer"
cp -R scripts/packed-consumer "$consumer"
mkdir -p "$consumer/artifacts"
pnpm --filter @fixture/alpha pack --out "$consumer/artifacts/fixture-alpha.tgz"
pnpm --filter @fixture/beta pack --out "$consumer/artifacts/fixture-beta.tgz"
cd "$consumer"
pnpm install --offline
node runtime.mjs
pnpm --dir "$OLDPWD/fixtures/alpha" exec tsc --project "$consumer/tsconfig.json"
```

The `runtime.mjs` scenario uses only standard ESM imports and has no Node.js-specific APIs, so another runtime can execute it from the same installed consumer directory. The TypeScript project is checked with the repository's pinned `tsc`; the consumer keeps no development dependencies of its own.

## Verifying portable behavior across runtime families

```sh
pnpm verify:portable
```

This command builds and packs both fixtures, installs the tarballs in a fresh consumer outside the workspace with `pnpm install --offline`, and runs the same portable scenario from `scripts/packed-consumer/portable.mjs` on five runtime families. The scenario imports only the public `@fixture/alpha` and `@fixture/beta` entry points, uses standard ESM and no host APIs, and returns deterministic results for fixed inputs. The verifier compares every host's result with a literal expected result and fails if a host cannot load the packed packages or returns a different value.

Each host keeps its setup outside the portable scenario:

- **Node.js** runs `portable-runner.mjs` in the installed consumer.
- **Bun** runs the same runner with the packed packages installed in the consumer's `node_modules`.
- **Deno** runs the same runner with Node-compatible module resolution from the consumer's `node_modules`.
- **Browser** serves the consumer directory over local HTTP and loads `portable.mjs` in Chromium through an import map that points the two package specifiers at the installed packed ESM files. Playwright drives Chromium.
- **Edge** bundles the consumer's `portable.mjs` with esbuild into a Cloudflare Workers module and executes it in local `workerd` through Miniflare.

### Tested versions and representative hosts

GitHub Actions pins the same versions on every run:

| Runtime family | Representative host                            | Tested version                                     |
| -------------- | ---------------------------------------------- | -------------------------------------------------- |
| Node.js        | Node.js                                        | 26.15.1                                            |
| Bun            | Bun                                            | 1.5.0                                              |
| Deno           | Deno                                           | 2.9.9                                              |
| Browser        | Chromium via Playwright                        | Chromium 161.0.8219.4 with Playwright 1.66.1       |
| Edge           | Cloudflare Workers via `workerd` and Miniflare | `workerd` 1.20261216.1 with Miniflare 5.20261216.0 |

### Reproducing locally

Install Bun 1.5.0 and Deno 2.9.9 and make both available on `PATH`. Then install the pinned workspace dependencies and the Playwright Chromium build:

```sh
bun --version   # 1.5.0
deno --version  # deno 2.9.9
pnpm install --frozen-lockfile
pnpm exec playwright install chromium
pnpm verify:portable
```

On Debian or Ubuntu, use `pnpm exec playwright install --with-deps chromium` to install the browser system dependencies as CI does. The packed consumer install remains offline; only installing the host tools and the Playwright browser needs network access.

### Host-specific limitations

- Node.js is tested on the documented Node.js 26.15.1 prerequisite. The verifier uses the Node.js process that runs it.
- Bun and Deno must be installed separately; they are not package dependencies. Deno resolves the bare package specifiers through the consumer's `node_modules` rather than `npm:` specifiers, and Deno Deploy is not exercised.
- The browser check covers Chromium only and needs an import map because browsers do not resolve bare package specifiers from `node_modules` themselves. Firefox, WebKit and mobile browsers are not exercised.
- The edge check uses local Cloudflare Workers `workerd` and an esbuild-produced bundle. It does not deploy to Cloudflare, use provider bindings, or exercise other edge runtimes such as Deno Deploy, Vercel Edge or Fastly Compute.
- The portable scenario covers public package execution and result equivalence. Type declarations and undeclared entry-point rejection remain covered by `pnpm verify:consumer`.

No production package exists yet, so release commands arrive with the remaining Phase 1 ticket.
