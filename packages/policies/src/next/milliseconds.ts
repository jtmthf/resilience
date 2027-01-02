import type { DurationInput } from '@resiliencejs/time'
import { parseDuration } from '@resiliencejs/time/internal'

/** Reads a Duration without its class, which would add more to a bundle than the whole policy. */
export function millisecondsOf(duration: DurationInput | undefined): number {
  const nanoseconds: unknown =
    typeof duration === 'string' ? parseDuration(duration) : duration?.nanoseconds
  if (typeof nanoseconds !== 'bigint') {
    throw new TypeError("Expected a Duration or duration text such as '10s'")
  }
  return Math.ceil(Number(nanoseconds) / 1e6)
}
