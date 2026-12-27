import type { UserConfig } from 'tsdown'
import { packageConfig } from '../../scripts/tsdown-config.ts'

export default packageConfig({
  entry: ['src/index.ts', 'src/internal.ts', 'src/testing.ts'],
  imports: ['@resiliencejs/cancellation', '@resiliencejs/time'],
}) satisfies UserConfig
