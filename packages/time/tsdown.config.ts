import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts', 'src/system.ts', 'src/testing.ts'],
  format: ['esm'],
  dts: true,
  hash: false,
  clean: true,
  outDir: 'dist',
  platform: 'neutral',
  fixedExtension: false,
})
