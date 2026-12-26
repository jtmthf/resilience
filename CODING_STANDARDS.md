# Coding standards

Judgement calls for review. Oxlint, TypeScript and `pnpm check` enforce the mechanical rules. The [ADRs](docs/adr) and [GLOSSARY.md](GLOSSARY.md) are also standards.

## Machinery earns its place

Use a feature of an adopted tool before writing a script around it. New scripts, harnesses and private packages name the failure they catch that no existing check does. Flag any that can't, including ones an issue suggested.

## One class per concept

Export the implementing class under its public name. Treat an internal rename, a re-exported alias or a double assertion as a sign that the types need a simpler shape.

## Name ambiguous arguments

Oxlint caps declared parameters at two, except in property tests, where fast-check passes one argument per generator. Variadic arguments are allowed when each argument plays the same role, as in `compose(...policies)`. A rest parameter counts as one declaration regardless of how many arguments the caller supplies.

For two fixed parameters of the same type, use a named object unless the function name makes each role clear. For example, `compare(left, right)` is clear, while `linear(initial, increment)` was ambiguous.

## Behavior tests go in portable tests

Follow [choosing a test](docs/compatibility.md#choosing-a-test). `fixtures/compat` covers built declarations, the host capability probes and the deterministic execution scenario. Packaging is checked by tsdown, publint and knip during builds and `pnpm check`. A new export needs portable tests and joins `fixtures/compat` only when it affects what it covers.
