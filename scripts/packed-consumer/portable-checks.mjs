import { runPortableScenario } from './portable.mjs'
import { runUsingScenario } from './using.mjs'

export async function runPortableChecks() {
  return {
    scenario: await runPortableScenario(),
    using: runUsingScenario(),
  }
}
