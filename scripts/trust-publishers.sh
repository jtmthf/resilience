#!/usr/bin/env bash
# Configure npm trusted publishing for every released package.
# npm requires an interactive 2FA browser approval; the first approval covers the rest.
set -euo pipefail

cd "$(dirname "$0")/.."
repository=jtmthf/resilience
workflow=release.yml
environment=npm

for package in time cancellation schedule execution policies sync admission core neverthrow; do
  name=$(jq -r .name "packages/$package/package.json")
  npm trust github "$name" \
    --repository "$repository" \
    --file "$workflow" \
    --environment "$environment" \
    --allow-publish \
    --allow-stage-publish \
    --yes
done

echo 'Trusted publishers configured. Publish through release.yml within two days, or the new configurations expire.'
