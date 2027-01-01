import * as publintModule from 'publint'
import * as publintUtils from 'publint/utils'

export interface PackageBuildOptions {
  readonly entry: readonly string[]
  readonly imports: readonly string[]
}

interface PackageBuildConfig {
  entry: string[]
  format: 'esm'[]
  dts: true
  hash: false
  unbundle: true
  clean: true
  outDir: 'dist'
  platform: 'neutral'
  target: 'es2024'
  fixedExtension: false
  deps: {
    onlyImport: string[]
  }
  publint: {
    module: [typeof publintModule, typeof publintUtils]
    strict: true
  }
}

const failingPublint = {
  publint: async (options?: Parameters<typeof publintModule.publint>[0]) => {
    const result = await publintModule.publint(options)
    return {
      ...result,
      messages: result.messages.map((message) => ({
        ...message,
        type: 'error' as const,
      })),
    }
  },
} satisfies typeof publintModule

export function packageConfig({ entry, imports }: PackageBuildOptions): PackageBuildConfig {
  return {
    entry: [...entry],
    format: ['esm'],
    dts: true,
    hash: false,
    // Bundlers drop whole modules more reliably than statements within one.
    unbundle: true,
    clean: true,
    outDir: 'dist',
    platform: 'neutral',
    target: 'es2024',
    fixedExtension: false,
    deps: {
      onlyImport: [...imports],
    },
    publint: {
      module: [failingPublint, publintUtils],
      strict: true,
    },
  }
}
