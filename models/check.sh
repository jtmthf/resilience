#!/usr/bin/env bash
# Check bounded models. A configuration marked "Expect: violation" breaks a rule and checks one
# property, so a model that stops detecting the bug fails here.
# TLX checks every configuration. TLC checks large cases only when named.
# --shard <index>/<count> checks one part of the suite, so that CI can run the parts at the same time.
set -euo pipefail

checker=tlx
if [[ ${1:-} == --tlc ]]; then
  shift
  checker=tlc
  TLA2TOOLS="$(mise where http:tla2tools)/tla2tools.jar"
  export TLA2TOOLS
fi
export checker
shard=1/1
if [[ ${1:-} == --shard ]]; then
  shard=${2:-}
  if [[ ! $shard =~ ^[1-9][0-9]*/[1-9][0-9]*$ ]] || ((${shard%/*} > ${shard#*/} || $# > 2)); then
    echo 'usage: check.sh [--tlc] [--shard <index>/<count> | <configuration>...]' >&2
    exit 2
  fi
  shift 2
fi

# List this shard of the configurations that the find arguments select. Neighbors take similar time,
# so each goes to a different shard.
select_configs() {
  find models "$@" | LC_ALL=C sort | awk -v i="${shard%/*}" -v n="${shard#*/}" 'NR % n == i % n'
}

check() {
  local cfg=$1 output_mode=$2 dir name module workers=1 engine=-compile tmp output code=0 result=FAIL expected=''
  dir=$(dirname "$cfg") name=$(basename "$cfg")
  module=${name%%.*}
  # Use one worker for counterexamples. Large configurations check passing models.
  if [[ $name == *.large.cfg ]]; then workers=auto; fi
  # Compiling the pool takes seconds, and no case searches for long enough to repay that.
  if [[ $module == Pool ]]; then engine=-interp; fi
  if [[ $checker == tlx ]]; then
    output=$(cd "$dir" && tlx check "$module.tla" -workers "$workers" "$engine" -config "$name" 2>&1) || code=$?
  else
    # TLC unpacks its standard modules into the temporary directory, so concurrent runs cannot share one.
    tmp=$(mktemp -d)
    output=$(cd "$dir" && java -XX:+UseParallelGC -Djava.io.tmpdir="$tmp" -cp "$TLA2TOOLS" tlc2.TLC \
      -workers "$workers" -metadir "$tmp/states" -config "$name" "$module" 2>&1) || code=$?
    rm -rf "$tmp"
  fi

  if grep -q '^\\\* Expect: violation$' "$cfg"; then
    expected=' (violation expected)'
    # Both checkers exit with 12 or 13 for a violated property and other codes for a broken model.
    if [[ $code == 12 || $code == 13 ]]; then result=pass; fi
  elif [[ $code == 0 ]]; then
    result=pass
  fi

  if [[ $output_mode == verbose || $result == FAIL ]]; then echo "$output"; fi
  echo "$result $cfg$expected: $(grep 'distinct states found' <<<"$output" | tail -1)"
  [[ $result == pass ]]
}
export -f check

status=0
if (($#)); then
  for cfg in "$@"; do check "$cfg" verbose || status=1; done
else
  # TLX_JIT=1 skips the background C builds, which take cores from other checks and repay only long searches.
  # The child shell expands $1 to the configuration passed by xargs.
  # shellcheck disable=SC2016
  select_configs -name '*.cfg' ! -name '*.large.cfg' |
    TLX_JIT=1 xargs -n 1 -P 4 bash -euo pipefail -c 'check "$1" quiet' _ || status=1
  # Each large check uses all cores. Run them one at a time.
  if [[ $checker == tlx ]]; then
    large=$(select_configs -name '*.large.cfg') || status=1
    for cfg in $large; do check "$cfg" quiet || status=1; done
  fi
fi
exit "$status"
