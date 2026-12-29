/** Calls the most specific disposal method, if any, and returns what to wait for. */
export function dispose(resource: unknown): unknown {
  if (resource === null || (typeof resource !== 'object' && typeof resource !== 'function')) {
    return undefined
  }
  const asyncDispose = cleanupHook(resource, Symbol.asyncDispose)
  if (asyncDispose) return asyncDispose.call(resource)
  cleanupHook(resource, Symbol.dispose)?.call(resource)
  return undefined
}

function cleanupHook(resource: object, key: symbol): ((this: object) => unknown) | undefined {
  if (typeof key !== 'symbol') return undefined
  const hook: unknown = Reflect.get(resource, key)
  if (hook === undefined || hook === null) return undefined
  if (typeof hook !== 'function') throw new TypeError('Expected a disposal method')
  return function (this: object): unknown {
    return Reflect.apply(hook, this, [])
  }
}
