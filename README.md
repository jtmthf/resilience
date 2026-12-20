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
- Neither fixture exposes resilience APIs, declares third-party runtime dependencies or is published (`private: true`).
- Each fixture emits ESM and declarations to `dist/` with tsdown, and declares its only public entry point explicitly in `package.json` `exports`.
- `pnpm-workspace.yaml` declares the workspace packages and the shared `catalog` of tool versions. Packages reference catalog entries with `catalog:` so shared versions stay aligned.
- `pnpm-lock.yaml` is the committed lockfile.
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

## Verifying the fixture workflow

```sh
pnpm verify:fixtures
```

This command checks that selecting the prerequisite skips the dependent, selecting the dependent from clean outputs builds the prerequisite, repeated builds restore cached outputs, changing the prerequisite invalidates affected results, both fixtures type-check, and a deliberate type error fails type checking. It restores any modified source files and runs in GitHub Actions.

No production package exists yet, so test, lint and release commands arrive with the remaining Phase 1 tickets.
