import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dependencyFields = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
]

function compareNames(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

function listWorkspacePackages() {
  const result = spawnSync('pnpm', ['list', '--recursive', '--depth', '-1', '--json'], {
    cwd: root,
    encoding: 'utf8',
  })
  if (result.error) {
    throw result.error
  }
  if (result.status !== 0) {
    throw new Error(`pnpm list failed\n${result.stdout ?? ''}${result.stderr ?? ''}`)
  }
  return JSON.parse(result.stdout)
}

const listedPackages = listWorkspacePackages()
const manifests = new Map()

for (const listed of listedPackages) {
  if (!listed.name || !listed.path) {
    continue
  }
  const manifestPath = resolve(listed.path, 'package.json')
  if (!existsSync(manifestPath)) {
    throw new Error(`Missing package.json for ${listed.name}: ${manifestPath}`)
  }
  manifests.set(listed.name, JSON.parse(readFileSync(manifestPath, 'utf8')))
}

const packageNames = [...manifests.keys()].sort(compareNames)
const dependenciesByName = new Map()

for (const name of packageNames) {
  const manifest = manifests.get(name)
  const workspaceDependencies = new Set()

  for (const field of dependencyFields) {
    const declared = manifest[field]
    if (!declared || typeof declared !== 'object') {
      continue
    }
    for (const dependency of Object.keys(declared)) {
      if (manifests.has(dependency)) {
        workspaceDependencies.add(dependency)
      }
    }
  }

  dependenciesByName.set(name, [...workspaceDependencies].sort(compareNames))
}

const state = new Map(packageNames.map((name) => [name, 'unvisited']))
const stack = []
const cycles = []
const seenCycles = new Set()

function rotateToSmallest(nodes) {
  let smallestIndex = 0
  for (let index = 1; index < nodes.length; index += 1) {
    if (nodes[index] < nodes[smallestIndex]) {
      smallestIndex = index
    }
  }
  return [...nodes.slice(smallestIndex), ...nodes.slice(0, smallestIndex)]
}

function visit(name) {
  state.set(name, 'visiting')
  stack.push(name)

  for (const dependency of dependenciesByName.get(name)) {
    const dependencyState = state.get(dependency)
    if (dependencyState === 'visiting') {
      const cycleStart = stack.indexOf(dependency)
      const cycleNodes = rotateToSmallest(stack.slice(cycleStart))
      const key = cycleNodes.join(' -> ')
      if (!seenCycles.has(key)) {
        seenCycles.add(key)
        cycles.push([...cycleNodes, cycleNodes[0]])
      }
    } else if (dependencyState === 'unvisited') {
      visit(dependency)
    }
  }

  stack.pop()
  state.set(name, 'visited')
}

for (const name of packageNames) {
  if (state.get(name) === 'unvisited') {
    visit(name)
  }
}

if (cycles.length > 0) {
  console.error(`Workspace dependency ${cycles.length === 1 ? 'cycle' : 'cycles'} detected:`)
  for (const cycle of cycles) {
    console.error(`  ${cycle.join(' -> ')}`)
  }
  console.error(
    '\nRemove one workspace dependency from each cycle so packages remain independently buildable.',
  )
  process.exit(1)
}

console.log(`Workspace dependency graph is acyclic (${packageNames.length} packages checked).`)
