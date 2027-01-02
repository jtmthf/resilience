import { rehypeCodeDefaultOptions } from 'fumadocs-core/mdx-plugins'
import { defineConfig } from 'fumadocs-mdx/config'
import { transformerTwoslash } from 'fumadocs-twoslash'

export default defineConfig({
  mdxOptions: {
    rehypeCodeOptions: {
      // The default themes have too little contrast for WCAG AA.
      themes: { light: 'github-light-high-contrast', dark: 'github-dark-high-contrast' },
      transformers: [...(rehypeCodeDefaultOptions.transformers ?? []), transformerTwoslash()],
    },
  },
})
