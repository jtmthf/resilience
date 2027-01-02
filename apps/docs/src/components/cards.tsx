import { asMarkdown, md } from 'fumadocs-core/server'
import { Card as FumadocsCard, Cards as FumadocsCards } from 'fumadocs-ui/components/card'
import type { ReactNode } from 'react'

export function Cards({ children }: { children: ReactNode }) {
  if (asMarkdown()) return children
  return <FumadocsCards className="cards">{children}</FumadocsCards>
}

interface CardProps {
  readonly title: string
  readonly href?: string
  readonly children: ReactNode
}

export function Card({ title, href, children }: CardProps) {
  if (asMarkdown()) return md`- ${href ? `[${title}](${href})` : `**${title}**`}: ${children}\n`
  return (
    <FumadocsCard title={title} href={href}>
      {children}
    </FumadocsCard>
  )
}
