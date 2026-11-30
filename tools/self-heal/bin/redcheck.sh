#!/usr/bin/env bash
# Red on base (the harness's redcheck, for stale-test fixes): drop the tests the fix changed onto
# the PR's BASE code and run the route's commands there. They should FAIL: an updated test
# describes the PR's new behaviour. If they also pass on base, the update may have loosened them.
# Informational: recorded in the ledger (`red=1|0`) and shown on the proposal; it decides nothing.
#
# usage: redcheck.sh <config.json> <route> <base-ref> <changed.txt> <out.json>
# Runs in a throwaway git worktree; the working tree under repair is never touched.
set -uo pipefail
cfg="$(realpath "$1")"; route="$2"; base_ref="$3"; changed="$4"; out="$5"
here="$(cd "$(dirname "$0")" && pwd)"
note() { jq -n --arg n "$1" --arg b "${base:-}" '{red: null, base: $b, files: [], note: $n}' > "$out"; exit 0; }

base=$(git merge-base "origin/$base_ref" HEAD 2>/dev/null) || note "no merge base with origin/$base_ref"
mapfile -t pats < <(jq -r '.guard.test_file_patterns[]' "$cfg")
files=()
while IFS= read -r f; do
  [ -n "$f" ] && [ -f "$f" ] || continue
  for p in "${pats[@]}"; do if printf '%s' "$f" | grep -Eq -- "$p"; then files+=("$f"); break; fi; done
done < "$changed"
[ "${#files[@]}" -gt 0 ] || note "no changed test files"

wt="${RUNNER_TEMP:-/tmp}/self-heal-redcheck"
rm -rf "$wt"; git worktree prune
git worktree add --quiet --detach "$wt" "$base" || note "could not check out $base"
trap 'git worktree remove --force "$wt" > /dev/null 2>&1 || rm -rf "$wt"' EXIT
mapfile -t links < <(jq -r --arg r "$route" '.routes[$r].redcheck.link[]?' "$cfg")
for l in "${links[@]}"; do [ -e "$l" ] && [ ! -e "$wt/$l" ] && ln -s "$PWD/$l" "$wt/$l"; done
for f in "${files[@]}"; do mkdir -p "$wt/$(dirname "$f")" && cp "$f" "$wt/$f"; done

if (cd "$wt" && bash "$here/run-commands.sh" "$cfg" ".routes.$route" "$wt/.redcheck.log" > /dev/null 2>&1); then red=false; else red=true; fi
printf '%s\n' "${files[@]}" | jq -R . | jq -s --argjson red "$red" --arg b "$base" \
  '{red: $red, base: $b, files: ., note: (if $red then "" else "the updated tests also pass on the base code" end)}' > "$out"
tail -n 20 "$wt/.redcheck.log" 2>/dev/null || true
