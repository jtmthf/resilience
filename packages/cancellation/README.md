# @resiliencejs/cancellation

Group work under one abort signal. A scope can follow a parent scope, an external signal or both.

```js
import { withCancellationScope } from '@resiliencejs/cancellation'

export function readPages(urls, signal) {
  return withCancellationScope(
    (scope) =>
      Promise.all(
        urls.map(async (url) => {
          const response = await fetch(url, { signal: scope.signal })
          return response.text()
        }),
      ),
    { signal },
  )
}
```

The scope is disposed when the callback settles. If one request rejects, disposal signals
the other requests to stop.

For manual control, call `createCancellationScope({ parent, signal })`. Use `cancel(reason)`
to stop work and `dispose()` to release the scope, or declare it with `using`.
`scope.cancellation` records the winning source and original reason. A caller can abort with
a `DeadlineExceededError` even when the scope itself has no deadline.

See the [scope contract](https://github.com/jtmthf/resilience/blob/main/packages/cancellation/src/scope.ts) for propagation and ownership.
