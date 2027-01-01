# Coding standards

Judgement calls for review. Oxlint, TypeScript and `pnpm check` enforce the mechanical rules. The [ADRs](docs/adr) and [GLOSSARY.md](GLOSSARY.md) are also standards.

## Machinery earns its place

Use a feature of an adopted tool before writing a script around it. New scripts, harnesses and private packages name the failure they catch that no existing check does. Flag any that can't, including ones an issue suggested.

## One class per concept

Export the implementing class under its public name. Treat an internal rename or a re-exported alias as a sign that the types need a simpler shape.

## Model states as a union

Prefer a discriminated union to related flags or optional fields whose combinations can contradict each other. Each member carries only the data that exists in that state. `AttemptEvidence` in [`repetition.ts`](packages/execution/src/repetition.ts) gives a completion certainty only to a settled attempt. Independent facts can stay separate booleans.

## Explain overloads that return `unknown`

TypeScript accepts an overload implementation returning `unknown` without checking it against the public signatures. Treat it as a hidden type assertion. Prefer a signature the compiler can check. Otherwise, add a comment in the implementation explaining why the value matches what each overload promises, as `get` does in [`attributes.ts`](packages/execution/src/attributes.ts).

## Type assertions in tests

In tests, use a type assertion only for invalid inputs or for values the types cannot describe, such as host internals. Narrow other values, including caught errors, with `instanceof` or a guard.

## Name ambiguous arguments

Use a rest parameter only when each argument plays the same role, as in `compose(...policies)`.

For two fixed parameters of the same type, use a named object unless the function name makes each role clear. For example, `compare(left, right)` is clear, while `linear(initial, increment)` was ambiguous.

## Rules come from the spec

The rules of a property test and the properties of a model state what callers are promised, not the order in which the code checks things. For each promise about precedence or order, name the rule that fails if the code swaps the two, and check that the generated cases reach it.

## Hot paths pay only for what they use

A hot path is anything that runs for each call, attempt, item or waiter. Write it lean the first time. Each performance pass so far has removed the same costs:

- **Work done before it is needed.** Try the immediate result first. Create waiters, scopes, signals, identities and lists when something needs them, and events only when someone observes ([ADR 0020](docs/adr/0020-create-an-operation-when-something-needs-it.md)).
- **Objects made only to call an internal function.** An options object, closure or array for each call adds up: options objects in cancellation scopes raised the allocation of a timeout by 13%. Pass a primitive or an object that already exists, keep callbacks in fields, and share constant results.
- **Getters in object literals.** Objects made for each call take their getters from a class ([ADR 0034](docs/adr/0034-give-per-call-objects-shared-getters.md)).
- **Promises and `await` that only pass a result along.** Return the promise that already exists, unless that changes when callers settle or which errors they see.

[Compare allocation](fixtures/bench/README.md#comparing-allocation) with the base revision and explain any increase in the PR. Keep a clearer form that costs more if the path isn't hot.

## Behavior tests go in portable tests

Follow [choosing a test](docs/compatibility.md#choosing-a-test). `fixtures/compat` covers built declarations, the host capability probes, the deterministic execution scenario, the `@resiliencejs/core` examples and [bundle size](fixtures/compat/tests/bundle-size.node.test.ts). Packaging is checked by tsdown, publint and knip during builds and `pnpm check`. A new export needs portable tests and a bundle size limit. Otherwise it joins `fixtures/compat` only when it affects what it covers.
