import { systemTimeSource } from '@resiliencejs/time/system'
import type { ExecutionRuntime } from './context.js'

const systemRandom = Object.freeze({ next: () => Math.random() })

export const DEFAULT_RUNTIME: ExecutionRuntime = Object.freeze({
  time: systemTimeSource,
  random: systemRandom,
  generateId: Symbol,
  observers: undefined,
})

export function resolveRuntime(
  services: Partial<ExecutionRuntime> | undefined,
  inherited: ExecutionRuntime | undefined,
): ExecutionRuntime {
  const parent = inherited ?? DEFAULT_RUNTIME
  if (services === undefined) return parent
  return Object.freeze({
    time: services.time ?? parent.time,
    random: services.random ?? parent.random,
    generateId: services.generateId?.bind(services) ?? parent.generateId,
    observers: services.observers ?? parent.observers,
  })
}
