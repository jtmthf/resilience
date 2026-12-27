/** A result that is available at once unless something had to wait for it. */
export type Settling<T> = T | Promise<T>

/** A native promise of the result, as callers outside the kernel expect. */
export function promised<T>(run: () => Settling<T>): Promise<T> {
  try {
    const result = run()
    return result instanceof Promise ? result : Promise.resolve(result)
  } catch (error) {
    return Promise.reject(error)
  }
}
