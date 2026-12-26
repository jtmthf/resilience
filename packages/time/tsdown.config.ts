import { packageConfig } from '../../scripts/tsdown-config.ts'

export default packageConfig({
  entry: ['src/index.ts', 'src/system.ts', 'src/testing.ts'],
  imports: [],
})
