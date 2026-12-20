import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts', 'src/system.ts'],
  format: ['esm'],
  dts: true,
  clean: true,
  outDir: 'dist',
  platform: 'neutral',
  fixedExtension: false,
})
