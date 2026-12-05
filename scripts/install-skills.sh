#!/usr/bin/env bash
# Symlink every skills/<name> into each agent's skills directory.
# Usage: scripts/install-skills.sh [target-dir ...]
# Default targets: ~/.claude/skills and ~/.codex/skills.
# Existing entries that are not symlinks are left alone and reported.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
targets=("$@")
[ ${#targets[@]} -eq 0 ] && targets=("$HOME/.claude/skills" "$HOME/.codex/skills")

for target in "${targets[@]}"; do
  mkdir -p "$target"
  linked=0
  for skill in "$repo"/skills/*/; do
    skill="${skill%/}"
    name="$(basename "$skill")"
    link="$target/$name"
    if [ -e "$link" ] && [ ! -L "$link" ]; then
      echo "skip $link (exists and is not a symlink)" >&2
      continue
    fi
    ln -sfn "$skill" "$link"
    linked=$((linked + 1))
  done
  echo "linked $linked skills into $target"
done
