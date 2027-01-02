# Writing about Resilience

Write for a TypeScript developer who understands promises and has a problem to solve. A coding agent may retrieve just one section. Give that section enough context to preserve the advice, its assumptions and the consequence of getting it wrong.

## Start with the decision

Name the work the reader wants to do. Prefer “Retry a failed HTTP request” to “Understanding the retry mechanism”. Give a useful starting point and explain when to choose differently.

“Timeouts provide a configurable mechanism for enforcing temporal constraints” leaves the reader guessing. Write this instead.

> A timeout limits how long you wait for a function to finish. The function can keep running after the timeout expires.

Use **you**, active verbs and familiar words. Introduce a term when the reader needs it. Use the [glossary](../GLOSSARY.md) for shared language and check the contract of the version you describe. If a term has changed, resolve the discrepancy before publishing. Avoid superlatives and claims such as “safe by default” that hide conditions.

## Choose the page that answers the question

| Section     | Reader's question            | What to include                                                                |
| ----------- | ---------------------------- | ------------------------------------------------------------------------------ |
| Get started | How do I use this?           | Install, run one example and build on it.                                      |
| Guides      | How do I solve this problem? | Show a failure, the simplest working solution and a case where it breaks down. |
| Concepts    | Why did that happen?         | Explain the mechanism, illustrate it and connect it to a decision.             |
| Reference   | What exactly does this do?   | State the contract, limits and interactions.                                   |
| Resources   | Should I adopt or upgrade?   | Give evidence, alternatives and a migration path.                              |

Keep introductions in the root and package READMEs short. Link to the canonical explanation. Until the site ships, update the existing guides and package documentation where readers find the behavior today. Keep contributor instructions and design history in the repository.

## Teach with a workload

Reuse a customer read for timeouts and retries, a payment for idempotency, a background job for polling, a batch of files for concurrency, a cache refresh for singleflight and an overloaded service for admission.

Show a result the reader can check. Then change one thing. For example, move a timeout across a retry and ask which calls share a budget. Show when the caller receives a result and when each attempt finishes. Explain why the difference matters to the next call.

Lead with what a feature does when used as intended. Leave edge cases out of titles and descriptions. Show the right way to do something, and explain an exception where a reader would meet it.

Keep safety advice next to the action it qualifies. Before showing a payment retry, explain how the receiving service recognizes the same payment. A timeout alone tells you nothing about whether money moved. When showing HTTP failures, explain that Fetch can fulfill with a 503 response and show how the example handles it.

End with the next useful decision. Link directly to a relevant heading using words that describe what the reader will find.

## Make examples trustworthy

- Use idiomatic TypeScript and inferred types. Reveal a type with Twoslash when it answers a question. Explain intentional compiler errors.
- Import from the public entry point readers install. Show the imports, inputs and observable result. Label application-specific setup and explain any values chosen for the example.
- Embed tested source where possible. Compile snippets against built packages and run behavioral examples with controlled inputs. Check the exact file the reader sees.
- Write for the API that the next release will have, so that pages do not need rewriting when it ships. Leave out notices about what is unfinished. Keep a page or link out until its API exists. Keep examples on one API. In migration material, label both versions, test each against its own dependencies and explain any change in defaults or guarantees.
- Show installation commands in synchronized npm, pnpm, Yarn and Bun tabs. Keep version guidance consistent across them.

## Write precise reference pages

Give each independently useful function, class or significant type a stable address. Group supporting types where readers use them. Start with one sentence and a minimal example.

Put members and options in tables with their type, default and meaning. Do not print declarations. The build fails when a page leaves out a public member, and generates package versions and source links. Explain defaults, units, limits, errors, cancellation, ownership and composition where relevant. Say what counts toward a limit. “Two retries allow up to three calls” is clearer than “the limit is two”. Include a common mistake and a link to a guide.

## Preserve the explanation in every format

Use descriptive headings, stable anchors and meaningful link text. Supply a specific title, summary, related pages and relevant package and concept metadata. Keep search terms natural.

For an interactive example, describe the starting conditions, order of events and outcome. Derive the text and the diagram from the same trace. Label states directly so readers can follow without color, animation or a pointer. Read the Markdown on its own and check that it retains the code, warnings and conclusions.

## Compare fairly

Name the workload and what each implementation guarantees. Compile equivalent examples against pinned versions. Explain when the alternative is a better fit. If a short script solves the problem, show it and say what the caller must maintain.

Publish reviewed measurements with the revision, runtime, host, inputs, method, spread, raw data and reproduction steps. Distinguish budgets from measurements. An immediate callback measures overhead. It cannot establish how quickly a remote service will respond.

## Review a change

Run the [repository checks](../CONTRIBUTING.md#everyday-checks). Verify the links, examples and affected reference pages. Read the changed section in isolation. Can a reader tell what to do, when the advice applies and what might still go wrong? Ask a reviewer to check those answers against the implementation.
