import { CancellationError } from '@resilience/cancellation'
import { createContext, type PolicyContext } from './context.js'
import { createContinuation } from './continuation.js'
import type { PolicyInfo } from './identity.js'
import { interruption, preferInterruption } from './interruption.js'
import type { Layer, LayerCall, OperationServices, RuntimePolicy } from './layer.js'
import type { PolicyInvocation } from './observation.js'
import { success, type Outcome } from './outcome.js'
import type { OperationStorage } from './storage.js'

interface PolicyServices extends OperationServices {
  readonly storage: OperationStorage
  readonly onPolicyFailure: (policy: PolicyInfo, error: unknown) => void
}

interface PolicyPosition {
  readonly policy: RuntimePolicy
  readonly downstream: Layer
}

/** How a policy invocation ended. */
interface Ending {
  /** What the policy itself supplied, passed on or failed with. */
  readonly outcome: Outcome<unknown>
  /** What the next outer layer receives, where an interruption takes precedence. */
  readonly answer: Outcome<unknown>
}

/** Wraps a policy around the layers below it. */
function createPolicyLayer(position: PolicyPosition, services: PolicyServices): Layer {
  const { policy, downstream } = position
  return {
    run: (call) => invokePolicy({ ...position, call }, services),
    canReplaceValues:
      downstream.canReplaceValues || policy.transform === true || policy.suppliesValue === true,
  }
}

/** Nests policies around a layer, outermost first. */
export function nestPolicies(
  policies: readonly RuntimePolicy[],
  { innermost, services }: { readonly innermost: Layer; readonly services: PolicyServices },
): Layer {
  return policies.reduceRight(
    (downstream, policy) => createPolicyLayer({ policy, downstream }, services),
    innermost,
  )
}

async function invokePolicy(
  { policy, downstream, call }: PolicyPosition & { readonly call: LayerCall },
  services: PolicyServices,
): Promise<Outcome<unknown>> {
  const { operation, runtime, publisher, scopes, classifications, storage } = services
  const { attributes, attemptType, parentPolicy } = call
  const info = Object.freeze({
    id: runtime.generateId(),
    name: policy.name,
    instance: policy.instance,
  })
  const openScope = scopes.open(
    { enclosing: parentPolicy?.openScope, cancellation: call.cancellation },
    { kind: 'policy', info },
  )
  const { scope, contextWith } = openScope
  let returned = false
  const { next, isReceived } = createContinuation(
    {
      downstream,
      call,
      policy: { id: info.id, openScope },
      isOpen: () => !returned && call.isOpen(),
      nest(policies) {
        const demanding = policies.find((candidate) => candidate.requiresSemantics === true)
        if (demanding && policy.requiresSemantics !== true) {
          throw new TypeError(
            `Policy "${policy.name}" must declare requiresSemantics to continue through "${demanding.name}"`,
          )
        }
        return nestPolicies(policies, { innermost: downstream, services })
      },
    },
    services,
  )
  const invocation: PolicyInvocation = {
    policy: info,
    attemptType,
    ...(parentPolicy && { parentPolicyId: parentPolicy.id }),
  }
  const emitEvent: PolicyContext['emitEvent'] = (type, payload) => {
    publisher?.policyEvent({ invocation, isClosed: returned, type, payload })
  }
  const fields = { operation, policy: info, runtime, storage, emitEvent }
  const context = createContext({ fields, scope }, attributes)
  publisher?.policyEntered(invocation)
  if (publisher?.isDelivering === true) await Promise.resolve()
  try {
    let ending: Ending
    try {
      const cancelled = interruption(scope.cancellation)
      if (cancelled) {
        ending = { outcome: cancelled, answer: cancelled }
      } else {
        const supplied = await policy.wrap(context, next)
        // An outcome retained from another invocation did not come from downstream.
        const outcome = isReceived(supplied) ? supplied : attribute(supplied, info)
        ending = { outcome, answer: preferInterruption(scope.cancellation, outcome) }
      }
    } catch (error) {
      const ended = interruption(scope.cancellation)
      // Passing on the reason for its own interruption is not a defect.
      if (ended && ended.error === error) {
        ending = { outcome: ended, answer: ended }
      } else {
        const outcome: Outcome<never> = {
          kind: 'failure',
          failureSource: 'policy-exception',
          error,
          policy: info,
        }
        services.onPolicyFailure(info, error)
        ending = { outcome, answer: ended ?? outcome }
      }
    } finally {
      returned = true
      scope.close(new CancellationError('The policy returned before this work finished'))
    }
    const { outcome, answer } = ending
    publisher?.policyExited(invocation, () => {
      // The next outer layer reuses this answer, so observing only adds classifier
      // calls for an outcome that an interruption discards.
      const { classification } = classifications.ofOperation(outcome, { attributes, contextWith })
      return { outcome, classification, attributes }
    })
    return answer
  } finally {
    scopes.layerReturned(scope)
  }
}

/** Records the policy that supplied an outcome. Throws if an untyped policy supplied none. */
function attribute<T>(outcome: Outcome<T>, policy: PolicyInfo): Outcome<T> {
  if (outcome.kind === 'failure') {
    return { kind: 'failure', failureSource: 'policy', error: outcome.error, policy }
  }
  return outcome.kind === 'success' ? { ...success(outcome.value), policy } : { ...outcome, policy }
}
