#!/usr/bin/env bash
# pnpm packs the workspace ranges. Publish only archives selected by the release commit.
set -euo pipefail
archives=$(cd "$1" && pwd)
mode=$2
case "$mode" in
  preview|stage|publish) ;;
  *) exit 2 ;;
esac

shopt -s nullglob
files=("$archives"/*.tgz)
remaining=${#files[@]}
(( remaining > 0 )) || { echo "No release archives found" >&2; exit 1; }

for package in time cancellation schedule execution policies sync admission core neverthrow; do
  name=$(jq -r .name "packages/$package/package.json")
  version=$(jq -r .version "packages/$package/package.json")
  scope=${name%%/*}
  archive="$archives/${scope#@}-$package-$version.tgz"
  if [[ ! -f "$archive" ]]; then continue; fi

  remaining=$((remaining - 1))
  tar -xOf "$archive" package/package.json | jq -e --arg name "$name" --arg version "$version" \
    '.name == $name and .version == $version and .private != true and .publishConfig.access == "public"' >/dev/null

  # A retry can follow a partially completed release. Never silently accept different bytes.
  metadata=$(mktemp)
  status=$(curl -sS -o "$metadata" -w '%{http_code}' "https://registry.npmjs.org/$name/$version")
  case "$status" in
    200)
      integrity="sha512-$(openssl dgst -sha512 -binary "$archive" | openssl base64 -A)"
      jq -e --arg integrity "$integrity" '.dist.integrity == $integrity' "$metadata" >/dev/null || {
        echo "$name@$version is on npm with different contents. Release it with a new change record" >&2
        exit 1
      }
      echo "Already published $name@$version"
      ;;
    404)
      if [[ "$mode" == preview ]]; then
        npm stage publish "$archive" --ignore-scripts --access public --dry-run
      elif [[ "$mode" == stage ]]; then
        npm stage publish "$archive" --ignore-scripts --access public --provenance
      else
        npm publish "$archive" --ignore-scripts --access public --provenance
      fi
      ;;
    *) echo "Unexpected registry status $status for $name@$version" >&2; exit 1 ;;
  esac
done

(( remaining == 0 )) || { echo "Unexpected release archive" >&2; exit 1; }
