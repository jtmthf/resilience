import { runPortableScenario } from './portable.mjs'
import { runUsingScenario } from './using.mjs'

const result = {
  scenario: await runPortableScenario(),
  using: runUsingScenario(),
}

console.log(JSON.stringify(result))
