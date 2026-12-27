# State the type of values a policy supplies on the policy itself

A fallback can answer with a value of its own type for work whose type is unknown when the policy is created. `Policy<Added>` and `Pipeline<Added>` name that type, and composing them adds it to the result. Supplying a synthetic outcome is something any policy can do, so it is a property of a policy instead of another kind of policy.

A policy that supplies values also sets `suppliesValue`, because the kernel cannot see `Added` at runtime. The kernel withholds a late success from any policy outside it. That success never reached the inner policy, which might have replaced it, so passing it on would bypass the policy. `definePolicy` rejects `Added` without the marker. An object that declares the type `Policy<Added>` directly is not checked.

## Considered options

- **A separate widening policy** with its own definer and pipeline type. We built this first and dropped it. It added three public names and another case to every composition rule for what is only a type parameter.
- **`defineTransform`** fixes the input type when the policy is created, which a fallback cannot know.
- **A type-level map from input to result**, which could also express `T` to `T[]` for collected results. A prototype passed the existing type tests. Custom maps could still give a wrong result type without an error, and a policy with a narrower type could no longer stand in for a wider one. Collected results [use a transform instead](0018-state-the-type-of-collected-results.md).

## Consequences

`Policy` and `Pipeline` carry an optional `supplied` member that never exists at runtime. TypeScript cannot infer `Added` through the generic `wrap` of a type that extends `Policy`, such as `ExecutablePolicy`. It also ignores `Added` when comparing generic methods, so without the member it would accept a `Pipeline<null>` as a `Pipeline`.
