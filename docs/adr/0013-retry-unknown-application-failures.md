# Let the built-in retry policy consider unclassified application failures

The kernel defaults ordinary application exceptions and attempt timeouts to unknown retryability. A developer who explicitly adds retry expects these outcomes to be candidates without supplying a classifier, so the built-in policy opts in for those cases. Explicit non-retryable classifications still stop retry, custom policies retain the conservative default, and every physical attempt remains subject to [repetition safety](0010-enforce-repetition-safety-at-invocation.md).
