#!/usr/bin/env bash
# Check bounded models. A configuration marked "Expect: violation" breaks a rule and checks one
# property, so a model that stops detecting the bug fails here.
# With no arguments, check every configuration except *.large.cfg. Named ones print TLC's output.
set -euo pipefail

check() {
  local cfg=$1 output_mode=$2 dir name module workers=1 tmp output code=0 result=FAIL expected=''
  dir=$(dirname "$cfg") name=$(basename "$cfg")
  module=${name%%.*}
  # One worker always finds the same shortest counterexample.
  if [[ $name == *.large.cfg ]]; then workers=auto; fi
  # TLC unpacks its standard modules into the temporary directory, so concurrent runs cannot share one.
  tmp=$(mktemp -d)
  output=$(cd "$dir" && java -XX:+UseParallelGC -Djava.io.tmpdir="$tmp" -cp "$TLA2TOOLS" tlc2.TLC \
    -workers "$workers" -metadir "$tmp/states" -config "$name" "$module" 2>&1) || code=$?
  rm -rf "$tmp"

  if grep -q '^\\\* Expect: violation$' "$cfg"; then
    expected=' (violation expected)'
    # TLC exits with 12 or 13 for a violated property and other codes for a broken model.
    if [[ $code == 12 || $code == 13 ]]; then result=pass; fi
  elif [[ $code == 0 ]]; then
    result=pass
  fi

  if [[ $output_mode == verbose || $result == FAIL ]]; then echo "$output"; fi
  echo "$result $cfg$expected: $(grep 'distinct states found' <<<"$output" | tail -1)"
  [[ $result == pass ]]
}
export -f check

TLA2TOOLS="$(mise where http:tla2tools)/tla2tools.jar"
export TLA2TOOLS

if (($#)); then
  status=0
  for cfg in "$@"; do check "$cfg" verbose || status=1; done
  exit "$status"
else
  find models -name '*.cfg' ! -name '*.large.cfg' -print0 | sort -z |
    xargs -0 -n 1 -P 4 bash -euo pipefail -c 'check "$1" quiet' _
fi
