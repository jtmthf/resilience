# Publish HTML and Markdown from one source

Developers and coding agents need the same guarantees, examples and warnings. The docs app owns the public guides and reference. We author each page once in MDX and use the same tested examples and generated API data for HTML, Markdown and topic bundles.

Repository and package READMEs introduce the library and link to the full explanations. Contributor instructions and engineering decisions stay in the repository.

## Consequences

An interactive example needs a useful reading without the controls. For a timeline, publish the order of events and explain which result the caller receives. For a benchmark chart, include the measurements and the conditions under which we took them. Dropping the component from Markdown would lose part of the explanation.
