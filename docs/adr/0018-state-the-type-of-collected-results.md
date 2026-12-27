# State the type of collected results in a pipeline

`repeat` with `collect` turns `T` into `T[]` for work whose type is unknown when the policy is created. It returns a `TransformPolicy<Input, Input[]>`, and the caller states `Input`, as in `repeat<User>({ times: 3, collect: true })`. `compose` then checks the work and the inner policies against it. Without it, `Input` is `unknown` and a pipeline returns `unknown[]`.

Running work directly needs no stated type. Nothing else can change the values, so each method infers the array from the work.

## Considered options

- **A type-level map from input to result**, limited to built-in maps. A pipeline would infer the array, and a closed set avoids the wrong result types that [custom maps allowed](0017-type-values-that-policies-supply.md). A policy with a narrower type still could not stand in for a wider one, and every composition rule would need another case for one option of one policy.
- **Returning `unknown[]` from direct execution too.** This needs no types of its own, but gives up inference where it is sound.

## Consequences

`CollectingPolicy` declares its own execution methods, because those of a composed transform return the stated type.
