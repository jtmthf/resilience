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
- `.oxlintrc.json` configures type-aware Oxlint and `.oxfmtrc.json` configures Oxfmt.
- `scripts/` contains the fixture workflow, quality check and workspace dependency validations.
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

No production package exists yet, so test and release commands arrive with the remaining Phase 1 tickets.
