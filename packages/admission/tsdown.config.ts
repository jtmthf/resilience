import type { UserConfig } from 'tsdown'
import { packageConfig } from '../../scripts/tsdown-config.ts'

export default packageConfig({
  entry: ['src/index.ts'],
  imports: ['@resiliencejs/cancellation', '@resiliencejs/sync', '@resiliencejs/time'],
}) satisfies UserConfig
