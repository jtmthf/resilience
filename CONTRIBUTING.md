# Developing Resilience

## Getting started

Use the Node.js version in [`.node-version`](.node-version) for development and the pnpm
version pinned in [`package.json`](package.json). The minimum supported runtime and
TypeScript versions are recorded in the [compatibility baseline](docs/compatibility.md).
Install pnpm once if needed.

```sh
npm install --global pnpm@12.30.1
pnpm install --frozen-lockfile
```

Bun and Deno are needed only for `pnpm check:compat`. With [mise](https://mise.jdx.dev),
`mise install bun deno` provides the versions pinned in [`mise.toml`](mise.toml), which
match the documented minimums. CI reads the same file for its minimum Bun and Deno versions.

The workspace catalog pins shared tool versions. pnpm rejects workspace dependency
cycles during installation. After changing dependencies, run `pnpm install` and
commit the updated lockfile.

## Documenting a public API change

Include the relevant reference, guides and tested examples in your change. Follow the
[documentation writing standard](docs/writing.md). If callers need to change their code,
show the upgrade and explain how behavior changes. The [site](apps/docs/README.md) holds the
consumer documentation for the new API.

## Everyday checks

Run `pnpm check` for the same build, formatting, lint, type, test and knip checks as CI.
Turbo runs independent tasks in parallel and caches each result. Use `pnpm format`
to apply formatting. Run `pnpm check:compat` for both compat jobs after installing
the [additional runtimes](#packaging-and-compatibility), and `pnpm check:docs` for the docs job
after [installing Chromium](apps/docs/README.md#run-it).

You can run `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build` and
`pnpm format:check` separately. Turbo builds upstream declarations before lint,
type checking and tests. For example, linting cancellation builds time first.
The portable suites belong to [`@fixture/compat`](fixtures/compat/package.json), so add
each new public package to its dependencies.

TypeScript checks source, tests and build configurations. Knip checks dependency
declarations and ignores the private packages bundled into their consumers. Schedule
also checks its source with ES-only declarations because its test tools
need DOM types. The [coding standards](CODING_STANDARDS.md) cover the
judgement calls that these tools cannot check.

To work on a single package or fixture, filter the task from the workspace root.

```sh
pnpm exec turbo run build --filter=@resiliencejs/schedule
pnpm exec turbo run test --filter=@resiliencejs/time
```

To replay a failing property, temporarily pass the reported `{ seed, path }` as the
second argument to the failing `assert` call, for example in
[the Duration properties](packages/time/tests/duration.property.portable.test.ts), and rerun that
package's test command. Remove the replay options afterward.

## Concurrency stress

Run `pnpm check:stress` after changing synchronization primitives or wait interruption. It runs the extended concurrency workloads with fixed replayable seeds, checks progress and host-specific retention after quiescence, and prints a failure trace and replay command when a workload fails. Smaller deterministic regression cases run in `pnpm check`. See the [stress guide](fixtures/stress/README.md) for the workloads and how to add one.

## Protocol models

Synchronization protocols are modeled in TLA+ before they are implemented. Run
`pnpm check:models` after changing `models/`, `packages/admission/`, `packages/sync/` or `mise.toml`. It needs mise, which
installs the pinned TLX binary. See the [model guide](models/README.md) for reference checks with TLC.

## Packaging and compatibility

`pnpm check:compat` runs shared package tests in Node.js, Chromium, Cloudflare
Workers, Bun and Deno, along with host capability probes and a deterministic replay
of the built packages. Use `*.portable.test.ts` for shared cases. See
[choosing a test](docs/compatibility.md#choosing-a-test) for runner-specific cases.

Builds run tsdown with publint and reject imports outside each package's declared
dependencies. `pnpm check` also runs knip against dependency declarations and typechecks
the shared build configuration. Compatibility checks run entirely from the workspace
against built entry points and declarations. Run `pnpm check:pack` to install and test the release tarballs in a temporary project.

To reproduce locally, install the minimum Bun and Deno versions from the
[compatibility baseline](docs/compatibility.md), install the pinned workspace
dependencies and the Playwright Chromium build, then run the compatibility checks:

```sh
bun --version   # at least 1.5.0
deno --version  # at least 2.9.9
pnpm install --frozen-lockfile
pnpm --filter @fixture/compat exec playwright install chromium
pnpm check:compat
```

## Releases

[Record a change](docs/releasing.md#record-a-change) for the automated release workflow. The [release guide](docs/releasing.md) covers npm setup, release pull requests and recovery.
