import type { UserConfig } from 'tsdown'
import { packageConfig } from '@fixture/tsdown-config'

export default packageConfig({
  entry: ['src/index.ts', 'src/internal.ts', 'src/testing.ts'],
  imports: ['@resiliencejs/cancellation', '@resiliencejs/time'],
}) satisfies UserConfig
