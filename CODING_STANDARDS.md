# Coding standards

Judgement calls for review. Oxlint, TypeScript and `pnpm check` enforce the mechanical rules. The [ADRs](docs/adr) and [GLOSSARY.md](GLOSSARY.md) are also standards.

## Machinery earns its place

Use a feature of an adopted tool before writing a script around it. New scripts, harnesses and private packages name the failure they catch that no existing check does. Flag any that can't, including ones an issue suggested.

## One class per concept

Export the implementing class under its public name. Treat an internal rename or a re-exported alias as a sign that the types need a simpler shape.

## Model states as a union

Prefer a discriminated union to related flags or optional fields whose combinations can contradict each other. Each member carries only the data that exists in that state. `AttemptState` in [`attempts.ts`](packages/execution/src/attempts.ts) gives an outcome only to a settled attempt. Independent facts can stay separate booleans.

## Entry points only export

A package entry point re-exports from the modules that hold the implementation. Some entry points predate this rule and still contain code. Put new code in its own module there too.

## Explain overloads that return `unknown`

TypeScript accepts an overload implementation returning `unknown` without checking it against the public signatures. Treat it as a hidden type assertion. Prefer a signature the compiler can check. Otherwise, add a comment in the implementation explaining why the value matches what each overload promises, as `get` does in [`attributes.ts`](packages/execution/src/attributes.ts).

## Type assertions in tests

Reserve type assertions in tests for exercising invalid inputs.

## Name ambiguous arguments

Use a rest parameter only when each argument plays the same role, as in `compose(...policies)`.

For two fixed parameters of the same type, use a named object unless the function name makes each role clear. For example, `compare(left, right)` is clear, while `linear(initial, increment)` was ambiguous.

## Behavior tests go in portable tests

Follow [choosing a test](docs/compatibility.md#choosing-a-test). `fixtures/compat` covers built declarations, the host capability probes and the deterministic execution scenario. Packaging is checked by tsdown, publint and knip during builds and `pnpm check`. A new export needs portable tests and joins `fixtures/compat` only when it affects what it covers.
