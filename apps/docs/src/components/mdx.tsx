import * as Twoslash from 'fumadocs-twoslash/ui'
import defaultComponents from 'fumadocs-ui/mdx'
import type { MDXComponents } from 'mdx/types'
import { Card, Cards } from './cards'
import { Example } from './example'
import { Note } from './note'
import { Recorded } from './recorded'

const own = { Card, Cards, Example, Note, Recorded }

export const markdownComponents: MDXComponents = own

export const pageComponents: MDXComponents = { ...defaultComponents, ...Twoslash, ...own }
