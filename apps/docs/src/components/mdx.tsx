import * as Twoslash from 'fumadocs-twoslash/ui'
import defaultComponents from 'fumadocs-ui/mdx'
import type { MDXComponents } from 'mdx/types'
import { Note } from './note'
import { Recorded } from './recorded'

const own = { Note, Recorded }

export const markdownComponents: MDXComponents = own

export const pageComponents: MDXComponents = { ...defaultComponents, ...Twoslash, ...own }
