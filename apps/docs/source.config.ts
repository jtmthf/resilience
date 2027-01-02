import { rehypeCodeDefaultOptions } from 'fumadocs-core/mdx-plugins'
import { defineConfig } from 'fumadocs-mdx/config'
import { transformerTwoslash } from 'fumadocs-twoslash'
import { codeTheme } from './src/code-theme.ts'
import { asTargetEntry } from './src/lib/target-entry.ts'

interface Node {
  readonly type: string
  value?: string
  children?: Node[]
}

function renameEntries(node: Node): void {
  if (node.value !== undefined) node.value = asTargetEntry(node.value)
  node.children?.forEach(renameEntries)
}

export default defineConfig({
  mdxOptions: {
    rehypeCodeOptions: {
      themes: { light: codeTheme, dark: codeTheme },
      transformers: [
        ...(rehypeCodeDefaultOptions.transformers ?? []),
        transformerTwoslash(),
        // After the type checks of Twoslash, which need the entry point that exists today.
        { name: 'target-entry', root: renameEntries },
      ],
    },
  },
})
