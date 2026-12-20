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
- `fixtures/` holds the disposable, domain-neutral fixtures introduced by later Phase 1 work.
- `pnpm-workspace.yaml` declares the workspace packages and the shared `catalog` of tool versions. Packages reference catalog entries with `catalog:` so shared versions stay aligned.
- `pnpm-lock.yaml` is the committed lockfile.
- `renovate.json` configures Renovate to update workspace dependencies and catalog versions. Validate it with `npx --yes --package renovate renovate-config-validator renovate.json`.
- `docs/` contains the agreed phase scope, architecture decisions and agent documentation.

No production package exists yet, so build, test, lint and release commands arrive with the Phase 1 tooling and fixture tickets.
