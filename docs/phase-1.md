# Phase 1 — Repository boilerplate

Prove that a package can be built, tested, benchmarked and prepared for publication independently. Use disposable fixtures and leave the production package inventory empty. [Phase 2 covers time and cancellation](adr/0001-defer-concrete-architecture.md).

## Ongoing checks

The [contributor workflow](../README.md) covers installation, quality, builds, tests and packed consumption. Vitest benchmarks run on demand. The original checklist below records Phase 1 acceptance goals. It does not describe the current CI jobs.

The fixture demonstrations of failing tools, cache behavior and release rehearsals have been retired. Revisit concurrency stress and multi-runtime tests with the first relevant production behavior, detailed performance instrumentation with a representative workload, and publishing automation before the first release.

## Original implementation scope

- Retire the prototype packages and replace the README with verified contributor instructions. Preserve repository administration, agent configuration and agreed documentation.
- Use the latest stable tools at setup time. Pin pnpm, centralize shared versions in pnpm catalogs, commit the lockfile and configure Renovate.
- Use Turborepo for task ordering and caching, strict TypeScript for type checking, and tsdown for ESM and declaration output. Declare public exports explicitly.
- Run type-aware Oxlint and Oxfmt checks in GitHub Actions. Reject circular dependencies. Defer production package boundaries until there are real capabilities to organize.
- Use Vitest for unit and integration tests, fast-check for properties, and TypeScript and `expectTypeOf` for type assertions. Provide a separate concurrency stress command.
- Automate independent versioning and changelogs with `pnpm change` and `pnpm version -r`. Configure GitHub Actions for publishing with fixtures excluded from public releases.

## Original exit checks

Run these checks from a clean checkout with two domain-neutral fixtures, one depending on the other.

- [ ] Build each fixture by itself. Selecting the dependent fixture builds its prerequisite automatically.
- [ ] Run the test suites per fixture. Verify that an intentional dependency cycle fails validation.
- [ ] Install packed artifacts into a clean consumer and verify public imports and types. Exercise the same portable behavior in Node.js, Bun, Deno, a browser and an edge runtime.
- [ ] Benchmark each fixture independently, recording environment metadata, execution overhead, throughput, allocations, memory consumption and event-loop impact. Defer regression budgets until representative workloads exist.
- [ ] Rehearse a release in an isolated workspace. Verify the selected version bump, changelog, dependency ranges and tarball contents. Confirm that unrelated versions stay unchanged and nothing reaches a public registry.

## Design limits

Follow the [portable core decision](adr/0002-portable-core.md). Future packages will be grouped by responsibility and independently versioned. Keep primitives usable independently of policies. Prioritize correctness under concurrency, bounded resource use and predictable latency before optimizing overhead and throughput.

Leave error representation, cancellation rules, resource ownership, disposal, configuration, telemetry and state lifecycle contracts to the phases that introduce those behaviors.
