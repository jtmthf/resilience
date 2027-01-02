import { asMarkdown } from 'fumadocs-core/server'
import type { ReactNode } from 'react'

/** The code of the homepage with its recording, beside the introduction. */
export function Example({ children }: { children: ReactNode }) {
  if (asMarkdown()) return children
  return <div className="example not-prose">{children}</div>
}
