# Releasing to npm

Use **Actions → Release → Run workflow** on `main`, twice for each release:

1. Choose **pull-request** to open a pull request with the new versions and changelogs. Select
   **Approve workflows to run** in its merge box to start CI, which GitHub asks for each time a workflow
   updates a pull request. Merge it once CI passes. If other changes merged in the meantime, run
   **pull-request** again first, because a release with pending change records is refused.
2. Choose **stage** to submit the packages for approval on npm, as at launch. Reserve **publish** for
   later releases configured for direct trusted publishing. Both use the last merged release pull
   request, even if `main` has moved on, and also upload versions that earlier releases left behind.
   Approve or reject every staged version before you run **pull-request** again. Until npm has a
   version, pnpm gives the same one to the next release, and the run stops before uploading anything if the two differ.

Opening the pull request needs **Settings → Actions → General → Allow GitHub Actions to create and
approve pull requests**.

Merging or pushing alone never publishes.

## Before the first release

1. Sign in to npm, enable two-factor authentication and confirm publishing rights to
   [@resiliencejs](https://www.npmjs.com/org/resiliencejs) with the account that will create the token.
2. Create a GitHub Actions environment named `npm`. Restrict deployments to `main`
   and configure reviewers if desired. Environment approval gates the npm upload.
3. Run **pull-request**. Expect a changelog for each package with a pending record. Merge the
   pull request once CI passes.
4. Create a short-lived [granular npm token](https://docs.npmjs.com/creating-and-viewing-access-tokens/).
   Under **Packages and scopes**, select **Read and write (stage only)** and limit it
   to `@resiliencejs`. Leave **Bypass 2FA** unchecked and **Organizations** at **No access**.
   Store it in the GitHub `npm` environment as `NPM_STAGE_TOKEN`.
5. Run **stage**. For previously unpublished packages npm creates public
   `0.0.0-stage` placeholders. The tested 0.1.0 archives stay private pending approval.
6. In npm account settings open **Staged Packages**. Verify names, versions, the
   `latest` tag, publishers and checksums against the workflow artifact. Approve with
   2FA in dependency order, starting with time, then cancellation, schedule, execution,
   policies, sync, admission, core and finally neverthrow. See [npm staged publishing](https://docs.npmjs.com/staged-publishing/).

## Record a change

Include a change record with each user-visible change. Describe the effect for users.
Select every package whose own code needs publishing, including consumers of bundled helpers.

```sh
pnpm change @resiliencejs/time --bump patch --summary 'Fix rounding for negative durations.'
pnpm change status
```

Commit the generated Markdown file under `.changeset/`. Use `patch`, `minor` or
`major` for the intended bump. CI validates pending records with `pnpm change check`.
Leave records pending until the release that publishes them.

## Add a package

Set its version to `0.1.0`. The first release uses that version as it is, whatever its change records say. Add it to the [compat dependencies](../CONTRIBUTING.md#everyday-checks). Then add it after its dependencies to the package lists in `scripts/check-pack.sh`, `scripts/publish.sh`,
`scripts/trust-publishers.sh` and `.github/workflows/release.yml`. A trusted publisher can only be
configured for a package that exists on npm, so **stage** its first version with a token as in
[Before the first release](#before-the-first-release).

## What the workflow does

- `pnpm release:version` consumes the records, updates package versions, writes per-package
  `CHANGELOG.md` files and refreshes the ledger and lockfile. Run it locally only in a
  clean disposable checkout. pnpm consults the registry when planning version bumps.
- **pull-request** commits the result to `release/next`, replacing what was there, and opens or updates
  its pull request.
- **stage** and **publish** check out the last commit on `main` that changed a package's changelog. So change
  changelogs only through a release. They run both verification suites, install the packed tarballs offline and
  run an npm dry run for the packages of that release and for older versions that npm doesn't have.
- A separate job uploads the tested archives with public access and provenance, starting
  with dependencies and ending with their dependents. No installation or build runs with the npm secret.

## After publication

Verify `npm install @resiliencejs/core` in an empty project, run `npm ls --all` and
run the [README example](../README.md#retry-a-read) as an `.mjs` file. Expect `ready 2`.
Remove the pre-release notice after launch.

Revoke the staging token and delete `NPM_STAGE_TOKEN` from GitHub. Before the next release,
configure [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/) on each
package being released. Use GitHub Actions, owner `jtmthf`, repository `resilience`,
workflow `release.yml`, environment `npm` and permission to publish. Run
`bash scripts/trust-publishers.sh` from a logged-in npm CLI session to configure all nine
packages; npm asks for one browser 2FA approval. Set up the publishers shortly before
their first OIDC upload so the configurations stay valid. If they expire, delete them and
run the script again before publishing.

## Recover a partial release

If staging stopped midway, inspect and approve the matching staged versions first.
Pending versions cannot be staged twice. Fix the cause and **re-run failed jobs**
on the same Actions run. The upload job
uses the saved archives. It skips an existing version only when its registry integrity
matches the archive. A mismatch stops publication and needs investigation. Keep the
artifact until all uploads are verified. A new run builds the same release commit again.
Fixes on `main` reach it only through another release pull request, which needs a change record.
