import type { UserConfig } from 'tsdown'
import { packageConfig } from '../../scripts/tsdown-config.ts'

export default packageConfig({
  entry: ['src/index.ts'],
  imports: [
    '@resilience/cancellation',
    '@resilience/execution',
    '@resilience/policies',
    '@resilience/schedule',
    '@resilience/time',
  ],
}) satisfies UserConfig
