import { join, resolve } from 'node:path'

export const app = resolve(import.meta.dirname, '..')
export const repository = resolve(app, '../..')
/** Written by `pnpm generate` and included by pages. Never edit it by hand. */
export const generated = join(app, '.generated')
