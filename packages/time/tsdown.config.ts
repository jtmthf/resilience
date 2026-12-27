import type { UserConfig } from 'tsdown'
import { packageConfig } from '../../scripts/tsdown-config.ts'

export default packageConfig({
  entry: ['src/index.ts', 'src/internal.ts', 'src/system.ts', 'src/testing.ts'],
  imports: [],
}) satisfies UserConfig
