import * as publintModule from 'publint'
import * as publintUtils from 'publint/utils'
import type { UserConfig } from 'tsdown'

export interface PackageBuildOptions {
  readonly entry: readonly string[]
  readonly imports: readonly string[]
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

export function packageConfig({ entry, imports }: PackageBuildOptions): UserConfig {
  return {
    entry: [...entry],
    format: ['esm'],
    dts: true,
    hash: false,
    clean: true,
    outDir: 'dist',
    platform: 'neutral',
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
