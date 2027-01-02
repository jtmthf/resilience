import { asMarkdown, md } from 'fumadocs-core/server'
import { Callout } from 'fumadocs-ui/components/callout'
import type { ReactNode } from 'react'

/** Advice that has to stay beside the code it qualifies. */
export function Note({ warning = false, children }: { warning?: boolean; children: ReactNode }) {
  if (asMarkdown()) return md.linePrefix('> ')`**${warning ? 'Warning' : 'Note'}:** ${children}`
  return (
    <Callout data-note={warning ? 'Warning' : 'Note'} type={warning ? 'warn' : 'info'}>
      {children}
    </Callout>
  )
}
