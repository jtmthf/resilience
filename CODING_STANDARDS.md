# Coding standards

Judgement calls for review. Oxlint, TypeScript and `pnpm check` enforce the mechanical rules. The [ADRs](docs/adr) and [GLOSSARY.md](GLOSSARY.md) are also standards.

## Machinery earns its place

Use a feature of an adopted tool before writing a script around it. New scripts, harnesses and private packages name the failure they catch that no existing check does. Flag any that can't, including ones an issue suggested.

## One class per concept

Export the implementing class under its public name. Treat an internal rename, a re-exported alias or a double assertion as a sign that the types need a simpler shape.

## Name ambiguous arguments

Oxlint caps positional parameters at two. Two parameters of the same type also take a named object, unless the function name gives each its role: `compare(left, right)` is clear, `linear(initial, increment)` was not.

## Behavior tests go in portable tests

Follow [choosing a test](docs/compatibility.md#choosing-a-test). The packed consumer covers packaging, installed declarations and the deterministic execution scenario. A new export needs portable tests, and joins the packed consumer only when it affects one of those three.
