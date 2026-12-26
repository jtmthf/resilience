import type { UserConfig } from 'tsdown'
import { packageConfig } from '../../scripts/tsdown-config.ts'

export default packageConfig({
  entry: ['src/index.ts', 'src/compat.ts'],
  imports: [],
}) satisfies UserConfig
