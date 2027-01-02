# Render the docs with Fumadocs and Next.js

Most of a Resilience guide is prose, highlighted code and type information. We chose Fumadocs on the Next.js App Router so React Server Components can render that material without sending its rendering code to the browser. Interactive examples such as the execution timeline run in client components.

## Considered options

TanStack Start offers typed routes and works with Fumadocs on Vercel. Its Fumadocs integration renders MDX in client components. For a site where readers often open a single reference page, keeping that work on the server matters more to us.

## Consequences

We can prerender articles, but a static export alone cannot serve our search endpoint or select Markdown when a client requests it at an article's URL. Keep request handling on Vercel and verify that a cached response in one format never reaches a reader who requested the other.
