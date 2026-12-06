#!/usr/bin/env bash
# Install this repository's T3 workflows and skills as symlinks, so a `git pull` updates them.
#
#   scripts/install.sh                  workflows + the ready skills (ralph, council, architecture, plan, grilling,
#                                       verify-behavior, scope-discipline)
#   scripts/install.sh --all-skills     workflows + every skill in skills/
#   scripts/install.sh --skills a,b     workflows + the named skills
#   scripts/install.sh --uninstall      remove every link that points into this repository
#
# Targets (repeat --skill-dir for several):
#   --workflow-dir DIR   default: $T3CODE_WORKFLOWS, else ~/.t3/workflows
#   --skill-dir DIR      default: ~/.claude/skills and ~/.codex/skills
#
# Existing files or folders that are not symlinks are never replaced; they are reported.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# Skills that work without Pitako. The others still mention Pitako, CodeGraph or LSP.
ready_skills=(ralph council architecture plan grilling verify-behavior scope-discipline)

workflow_dir="${T3CODE_WORKFLOWS:-$HOME/.t3/workflows}"
skill_dirs=()
skills=("${ready_skills[@]}")
uninstall=false

while [ $# -gt 0 ]; do
  case "$1" in
    --all-skills) skills=(); for dir in "$repo"/skills/*/; do skills+=("$(basename "$dir")"); done ;;
    --skills) IFS=, read -r -a skills <<<"${2:?--skills needs a list}"; shift ;;
    --workflow-dir) workflow_dir="${2:?--workflow-dir needs a folder}"; shift ;;
    --skill-dir) skill_dirs+=("${2:?--skill-dir needs a folder}"); shift ;;
    --uninstall) uninstall=true ;;
    -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done
[ ${#skill_dirs[@]} -eq 0 ] && skill_dirs=("$HOME/.claude/skills" "$HOME/.codex/skills")

problems=0

# link SOURCE LINK: create or update a symlink; never replace a real file or folder.
link() {
  local source="$1" target="$2"
  if [ -e "$target" ] && [ ! -L "$target" ]; then
    echo "skip   $target (exists and is not a symlink)" >&2
    problems=$((problems + 1))
    return
  fi
  if [ -L "$target" ] && [ "$(readlink "$target")" = "$source" ]; then
    echo "ok     $target"
    return
  fi
  mkdir -p "$(dirname "$target")"
  ln -sfn "$source" "$target"
  echo "linked $target -> $source"
}

# unlink_ours DIR: remove the symlinks in DIR that point into this repository.
unlink_ours() {
  local dir="$1" entry
  [ -d "$dir" ] || return 0
  for entry in "$dir"/*; do
    if [ -L "$entry" ] && [[ "$(readlink "$entry")" == "$repo"/* ]]; then
      rm "$entry"
      echo "removed $entry"
    fi
  done
}

if $uninstall; then
  unlink_ours "$workflow_dir"
  for dir in "${skill_dirs[@]}"; do unlink_ours "$dir"; done
  exit 0
fi

echo "# workflows -> $workflow_dir"
for file in "$repo"/workflow/*.ts; do
  link "$file" "$workflow_dir/$(basename "$file")"
done

for dir in "${skill_dirs[@]}"; do
  echo "# skills -> $dir"
  for name in "${skills[@]}"; do
    if [ ! -f "$repo/skills/$name/SKILL.md" ]; then
      echo "skip   $name (no skills/$name/SKILL.md)" >&2
      problems=$((problems + 1))
      continue
    fi
    link "$repo/skills/$name" "$dir/$name"
  done
done

echo "# checks"
if ! command -v t3 >/dev/null 2>&1; then
  echo "warn   t3 is not on PATH: the workflows need T3 Code and the skills call its CLI" >&2
  problems=$((problems + 1))
elif t3 workflow list 2>&1 | grep -qi "workflows are off"; then
  echo "warn   workflows are off: turn on Settings -> Labs -> Workflows in T3 Code" >&2
  problems=$((problems + 1))
else
  echo "ok     t3 workflows are on"
fi

if [ "$problems" -gt 0 ]; then
  echo "done with $problems problem(s), see above" >&2
  exit 1
fi
echo "done"
