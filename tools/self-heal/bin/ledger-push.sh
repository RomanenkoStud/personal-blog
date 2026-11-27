#!/usr/bin/env bash
# Append records to the self-heal ledger branch and push, retrying on concurrent writers.
# Runs only in trusted jobs (publish, /heal commands, the weekly ledger job): never after PR code.
#
# usage: ledger-push.sh <repo owner/name> <branch> <records.jsonl> [summary.md]   (records may be empty with a summary)
# env:   PUSH_TOKEN (contents: write)
set -euo pipefail
repo="$1"; branch="$2"; records="$3"; summary="${4:-}"
if ! [ -s "$records" ] && ! [ -f "$summary" ]; then echo "ledger: nothing to append"; exit 0; fi
n=$(cat "$records" 2>/dev/null | wc -l)
# Ignore any user/system git config: hooks, credential helpers or URL rewrites must not see the token.
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0
url="https://x-access-token:${PUSH_TOKEN}@github.com/${repo}.git"
dir=$(mktemp -d)
git -C "$dir" init -q
git -C "$dir" config user.name "self-heal[bot]"
git -C "$dir" config user.email "41898282+github-actions[bot]@users.noreply.github.com"
for attempt in 1 2 3 4 5; do
  if git -C "$dir" fetch -q --depth=1 "$url" "refs/heads/$branch" 2>/dev/null; then
    git -C "$dir" checkout -q -B "$branch" FETCH_HEAD
  else
    git -C "$dir" checkout -q --orphan "$branch"
    git -C "$dir" rm -rqf . 2>/dev/null || true
    printf '# self-heal ledger\n\nOne JSON line per self-heal event (`ledger.jsonl`), written by the self-heal workflows.\nSee tools/self-heal/README.md on the default branch.\n' > "$dir/README.md"
  fi
  [ -s "$records" ] && cat "$records" >> "$dir/ledger.jsonl"
  [ -n "$summary" ] && [ -f "$summary" ] && cp "$summary" "$dir/SUMMARY.md"
  git -C "$dir" add -A
  git -C "$dir" diff --cached --quiet && { echo "ledger: no change"; exit 0; }
  git -C "$dir" commit -q -m "ledger: +$n record(s)"
  if git -C "$dir" push -q "$url" "HEAD:refs/heads/$branch"; then
    echo "ledger: appended $n record(s) to $branch"; exit 0
  fi
  echo "ledger: push raced another writer (attempt $attempt), retrying"
  sleep $((attempt * 2))
  rm -rf "$dir"; dir=$(mktemp -d); git -C "$dir" init -q
  git -C "$dir" config user.name "self-heal[bot]"
  git -C "$dir" config user.email "41898282+github-actions[bot]@users.noreply.github.com"
done
echo "::warning::self-heal ledger: could not push after 5 attempts"
