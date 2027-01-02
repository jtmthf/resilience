# Documentation site

The Resilience site for developers and coding agents. It is a private workspace app, so nothing here reaches a published package. [ADR 0043](../../docs/adr/0043-render-the-docs-with-nextjs.md), [0044](../../docs/adr/0044-publish-html-and-markdown-from-one-source.md) and [0045](../../docs/adr/0045-replay-sdk-execution-in-the-docs.md) record the main decisions. Follow the [writing standard](../../docs/writing.md).

## Run it

From the root of a clean checkout:

```sh
pnpm install --frozen-lockfile
pnpm exec turbo run build --filter=@resiliencejs/docs
pnpm --filter @resiliencejs/docs start
```

While writing, run `pnpm --filter @resiliencejs/docs dev` after that first build. Restart it after you change an example that a page records, a package or an `api` entry.

`pnpm check` builds the site and tests it over HTTP. `pnpm check:docs` also follows the reader's journeys in Chromium, which needs `pnpm --filter @resiliencejs/docs exec playwright install chromium`.

## Write a page

Add an MDX file under `content/`. The build checks its metadata, and the tests follow every link and anchor.

- `title` and `description` are required. The description has 50 to 160 characters.
- `related` lists the addresses of pages that answer the next question.
- `api` names the entry point and the exports that a reference page documents. `pnpm generate` writes their import and source link to `.generated/api/` for the page to include. It fails if the page does not mention every public member.
- Reference pages describe members and options in tables.
- `draft: true` keeps a page out of the site and every index.

The pages teach the API of [#296](https://github.com/jtmthf/resilience/issues/296) under its final name. Examples import `@resiliencejs/policies/next`, and the build shows `@resiliencejs/policies`. Remove `src/lib/target-entry.ts` when [#311](https://github.com/jtmthf/resilience/issues/311) removes the old API.

Put code in `examples/`, include it with `<include>` and test its behavior in `tests/examples.test.ts`. Add `twoslash` to the block if it imports only packages. A recording in `scripts/record.ts` runs an example on a controlled clock, and `<Recorded name="…" />` shows what happened. A component needs a Markdown form through `asMarkdown()`, or the build fails. When you add a guide, add the questions it answers to `tests/search.test.ts`.

## Deploy

Create a Vercel project with `apps/docs` as its root directory. Set `VERCEL_DEEP_CLONE=true` so that the sitemap can read when each page changed, and `SITE_URL` once the site has a domain. Only the production deployment can appear in search engines.

On the first preview, check what `next start` cannot show: that HTML responses carry `Vary: Accept`, and that asking for HTML and Markdown in both orders returns the right one from the CDN.

```sh
curl -sI "$PREVIEW/reference/timeout" | grep -i vary
curl -sI -H 'Accept: text/markdown' "$PREVIEW/reference/timeout" | grep -iE 'vary|content-type'
```
