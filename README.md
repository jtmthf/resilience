# Resilience

A TypeScript workspace for resilience primitives, policies and optional platform adapters.
There are no production packages yet. Two private fixtures exercise independent builds,
tests and packaging. `@fixture/beta` depends on `@fixture/alpha` through `workspace:^`.

## Getting started

Use the Node.js version in [`.node-version`](.node-version) and the pnpm version pinned
in [`package.json`](package.json). Install pnpm once if needed.

```sh
npm install --global pnpm@12.30.1
pnpm install --frozen-lockfile
```

The workspace catalog pins shared tool versions. pnpm rejects workspace dependency
cycles during installation. After changing dependencies, run `pnpm install` and
commit the updated lockfile.

## Everyday checks

```sh
pnpm lint
pnpm format:check
pnpm typecheck
pnpm test
pnpm build
pnpm verify:consumer
```

CI runs these checks in two jobs. Use `pnpm format` to apply formatting.
TypeScript checks both source and tests, including rejected usage examples.
tsdown emits ESM and declarations. Turbo builds prerequisites before dependent tasks.

To work on a single fixture, filter the task from the workspace root.

```sh
pnpm exec turbo run build --filter=@fixture/beta
pnpm exec turbo run test --filter=@fixture/alpha
```

To replay a failing property, temporarily pass the reported `{ seed, path }` as the
second argument to `assert` in [the property test](fixtures/alpha/tests/join-tokens.property.test.ts)
and rerun the alpha test command. Remove the replay options afterward.

## Packaging and benchmarks

`pnpm verify:consumer` builds both fixtures, checks the packed file lists and
dependency range, then installs both tarballs offline in a temporary directory.
Node checks public imports and rejects undeclared paths. TypeScript compiles a
consumer against the installed declarations. The temporary consumer overrides
alpha with its tarball because the fixtures are private.

Run `pnpm benchmark` on demand, or select one fixture with
`pnpm exec turbo run benchmark --filter=@fixture/beta`. Vitest compares source
functions on a fixed input. Turbo never caches measurements. Compare repeated
runs on the same host. These examples have no performance thresholds.

## Project scope

[Phase 1](docs/phase-1.md) records the original tooling exercises. Publishing is
disabled. Revisit native pnpm change records, versioning and publication when
the first public package is ready. Keep production packages under `packages/*`
and fixtures private.

[Architecture decisions](docs/adr/0001-defer-concrete-architecture.md) defer
production design until requirements are clear. The [portable core decision](docs/adr/0002-portable-core.md)
applies to future primitives and policies.
