# Give every call an idempotency key

Agreed on 2027-01-01 and not implemented yet. [The spec](https://github.com/jtmthf/resilience/issues/296) covers the whole API. It brings the idempotency contract forward from phase 16. Durable database stores stay there.

Work always receives an `idempotencyKey` that is the same for every attempt of one call. Sending it along makes a retry safe when the other side recognises keys. It is random unless the caller gives one, and only generated when read. A given key is used exactly as written.

`idempotent(store)` covers work whose other side does not recognise keys. It runs each key once and gives later calls the saved result. A second call waits for one that is still running, or is refused with `whenRunning: 'refuse'`. Failures are not saved. A timed-out call keeps its key until the work stops, and a late success is saved.

The store is always passed, so the code shows where results live and whether they survive a restart. A store claims a key in one atomic step, saves its result and releases it.

## Considered options

- **Requiring a prefix or an operation name with each key.** Two functions that both use `order.id` with one store share a key, and the second gets the first one's result. Enforcing a pattern on every caller costs more than this mistake justifies. Examples show keys such as `charge-${order.id}`.
- **Adding an operation's name to its key.** Renaming the operation would run old work again.
- **An in-memory store by default.** It would look durable and forget everything on a restart.
- **Calling it `dedupe`.** `idempotent` matches the key's name and is the word people search for.

## Consequences

Work can still run twice if its process dies after the effect and before the result is saved. Only a shared transaction, or the other side checking the key, prevents that.
