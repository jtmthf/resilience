#!/usr/bin/env bash
# A workspace link can resolve files missing from the published tarball.
set -euo pipefail

consumer=$(mktemp -d)
trap 'rm -rf "$consumer"' EXIT
for package in time cancellation schedule execution policies sync admission core neverthrow; do
  pnpm -C "packages/$package" pack --pack-destination "$consumer"
done

# The only third-party peer. Pack the installed copy, which an offline npm could not download.
mkdir "$consumer/peers"
npm pack "$(realpath packages/neverthrow/node_modules/neverthrow)" --ignore-scripts --silent \
  --pack-destination "$consumer/peers"

mkdir -p "$consumer/fixtures/compat"
cp tsconfig.base.json "$consumer/"
cp -R fixtures/compat/declarations "$consumer/fixtures/compat/"
mkdir -p "$consumer/fixtures/compat/tests"
cp fixtures/compat/tests/*-example.ts "$consumer/fixtures/compat/tests/"
awk '/^```js/ { example = 1; next } /^```/ && example { exit } example' README.md > "$consumer/example.js"

(
  cd "$consumer"
  echo '{"private":true,"type":"module"}' > package.json
  npm install --offline --ignore-scripts --no-audit --no-fund --cache ./cache ./*.tgz ./peers/*.tgz
  npm ls --all
  for package in node_modules/@*/*; do
    test -s "$package/README.md"
    test -s "$package/LICENSE"
  done
  node --input-type=module <<'JS'
import { globSync, readFileSync } from 'node:fs'
import assert from 'node:assert/strict'

for (const dir of globSync('node_modules/@*/*')) {
  const manifest = JSON.parse(readFileSync(`${dir}/package.json`, 'utf8'))
  for (const entry of Object.keys(manifest.exports)) {
    await import(manifest.name + entry.slice(1))
  }
  await assert.rejects(import(`${manifest.name}/dist/index.js`), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' })
}
JS
  test "$(node example.js)" = 'ready 2'
)
for config in es-only host capabilities; do
  pnpm exec tsc -p "$consumer/fixtures/compat/declarations/$config"
done

if [[ -n "${PACK_DESTINATION:-}" ]]; then
  cp "$consumer"/*.tgz "$PACK_DESTINATION/"
fi
