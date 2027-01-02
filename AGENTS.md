## Verifying a change

Run these from the workspace root.

- While iterating, run `pnpm exec turbo run test --filter=@resiliencejs/time -- <test file>` for one test file, with the path relative to the package. Turbo builds the upstream packages that tests import. Running Vitest directly skips that and can test stale builds. Tasks that pass print nothing. Add `--output-logs=full` before the `--` to see their output.
- Before every commit, run `pnpm format`, then `pnpm check`. It covers everything in CI's `verify` job.
- After changing anything under `packages/` or `fixtures/`, or `mise.toml`, also run `pnpm check:compat`. It needs [Bun, Deno and Chromium](CONTRIBUTING.md#packaging-and-compatibility). If a host is missing, report the check as not run.
- After changing anything under `apps/docs/`, also run `pnpm check:docs`. It needs [Chromium](apps/docs/README.md#run-it).
- After changing anything under `models/`, `packages/admission/` or `packages/sync/`, or `mise.toml`, also run `pnpm check:models`. It needs [mise](models/README.md#checking-the-models).

## Reviewing your work

Once your work is committed, and again after committing fixes from a review, follow [Reviewing commits](docs/agents/issue-tracker.md#reviewing-commits). It decides whether the new commits need a `code-review`. Run the ones it calls for yourself, as part of the task, before reporting the work as done.

## Coding standards

Before writing or reviewing code or tests, read [the coding standards](CODING_STANDARDS.md).

## Public API changes

Update the affected consumer documentation and examples in the same change. Follow the [documentation writing standard](docs/writing.md). Check the behavior against the built public packages and explain any change to existing callers.

## Agent skills

### Issue tracker

Issues and specs live in GitHub Issues in `jtmthf/resilience` via the `gh` CLI. See `docs/agents/issue-tracker.md`. Before opening, updating or merging a PR, read its "Closing work" section.

### Triage labels

Five canonical triage labels, default names (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout: `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

### Roadmap

Before planning a phase or drafting or revising a spec, read [the roadmap](docs/roadmap.md) for milestones, dependencies and scope boundaries.
