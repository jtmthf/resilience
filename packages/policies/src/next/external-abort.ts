import { createSubscriber } from '@resiliencejs/subscription'

export const onExternalAbort: (signal: AbortSignal, handler: () => void) => () => void =
  /* @__PURE__ */ createSubscriber<() => void>((handlers) => {
    for (const handle of handlers) handle()
  })
