import type { UserConfig } from 'tsdown'
import { packageConfig } from '@fixture/tsdown-config'

export default packageConfig({
  entry: ['src/index.ts', 'src/next.ts'],
  imports: [
    '@resiliencejs/cancellation',
    '@resiliencejs/execution',
    '@resiliencejs/schedule',
    '@resiliencejs/time',
  ],
}) satisfies UserConfig
