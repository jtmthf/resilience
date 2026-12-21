import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  dts: true,
  hash: false,
  clean: true,
  outDir: 'dist',
  platform: 'neutral',
  fixedExtension: false,
})
