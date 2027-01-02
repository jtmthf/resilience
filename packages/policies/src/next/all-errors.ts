/**
 * Makes `retry` throw an `AggregateError` with the errors of all its tries, oldest first, and the
 * last one as its `cause`. Pass it as `throws`.
 *
 * @param options.keep How many of the latest errors to keep. By default all of them, which takes
 * ever more memory if `retries` is `Infinity`.
 * @throws {RangeError} if `keep` is not a whole number from 1 or Infinity.
 */
export function allErrors({ keep = Infinity }: { readonly keep?: number | undefined } = {}): (
  soFar: AggregateError | undefined,
  error: unknown,
) => AggregateError {
  if (keep !== Infinity && !(Number.isSafeInteger(keep) && keep >= 1)) {
    throw new RangeError('Expected keep to be a whole number from 1, or Infinity')
  }
  return (soFar, error) => {
    // Created with a cause, which keeps that property hidden when it changes.
    const all = soFar ?? new AggregateError([], 'Every try failed', { cause: error })
    all.cause = error
    all.errors.push(error)
    if (all.errors.length > keep) all.errors.shift()
    return all
  }
}
