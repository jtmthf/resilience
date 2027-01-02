import { z } from 'zod'

/** What a reference page documents: its main export first, then the supporting types. */
export const apiSchema = z.strictObject({
  entry: z.string(),
  names: z.tuple([z.string()], z.string()),
})

export type ApiReference = z.infer<typeof apiSchema>
