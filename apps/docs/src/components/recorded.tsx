import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { asMarkdown, md } from 'fumadocs-core/server'
import type { Recording } from '../../scripts/record'

async function read(name: string): Promise<Recording> {
  const path = join(process.cwd(), '.generated', 'recordings', `${name}.json`)
  return JSON.parse(await readFile(path, 'utf8'))
}

const seconds = (milliseconds: number): string => `${milliseconds / 1000} s`

/** What the example beside it did when it ran against the built package. */
export async function Recorded({ name }: { name: string }) {
  const { description, spans, events } = await read(name)
  if (asMarkdown()) {
    const steps = events.map(({ at, text }) => `- **${seconds(at)}**: ${text}`).join('\n')
    return md`${`${description}\n\n${steps}`}`
  }
  const end = Math.max(...spans.map(({ to }) => to))
  return (
    <figure className="recorded not-prose">
      <figcaption>{description}</figcaption>
      <dl>
        {spans.map(({ name: label, from, to }) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>
              <span
                className="bar"
                style={{
                  insetInlineStart: `${(from / end) * 100}%`,
                  insetInlineEnd: `${(1 - to / end) * 100}%`,
                }}
              >
                <span>{seconds(to - from)}</span>
              </span>
            </dd>
          </div>
        ))}
      </dl>
      <ol>
        {events.map(({ at, text }) => (
          <li key={text}>
            <strong>{seconds(at)}</strong> <span>{text}</span>
          </li>
        ))}
      </ol>
    </figure>
  )
}
