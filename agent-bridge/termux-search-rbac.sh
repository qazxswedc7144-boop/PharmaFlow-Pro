#!/data/data/com.termux/files/usr/bin/bash
set -Eeuo pipefail

TASK_ID="RBAC-PR-1"
ROOT="\${1:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"
OUT_DIR="\${HOME}/.cache/pharmaflow-agent-bridge"
OUT_FILE="\${OUT_DIR}/RBAC-PR-1-search.txt"

if [[ ! -d "$ROOT" ]]; then
  printf 'ERROR: repository directory not found: %s\n' "$ROOT" >&2
  exit 2
fi

if ! command -v grep >/dev/null 2>&1; then
  printf 'ERROR: grep is required. Install with: pkg install grep\n' >&2
  exit 2
fi

mkdir -p "$OUT_DIR"
ROOT="$(cd "$ROOT" && pwd)"

{
  printf 'Task: %s\n' "$TASK_ID"
  printf 'Repository: %s\n' "$ROOT"
  printf 'Generated: %s\n' "$(date -Iseconds 2>/dev/null || date)"
  printf 'Mode: READ-ONLY; no uploads; no project changes\n'
  printf '\nSearch terms: Ensure t (case-insensitive), RBAC-PR-1\n'
  printf '%s\n' '============================================================'

  find "$ROOT" \
    -type d \( -name .git -o -name node_modules -o -name dist -o -name build \
      -o -name coverage -o -name .next -o -name .turbo -o -name vendor \
      -o -name .venv -o -name venv \) -prune -o \
    -type f \
      ! -name '.env*' ! -iname '*secret*' ! -iname '*credential*' \
      ! -iname '*private*key*' ! -iname '*.pem' ! -iname '*.key' \
      ! -iname '*.p12' ! -iname '*.pfx' ! -iname '*.jks' \
      ! -iname '*.db' ! -iname '*.sqlite*' \
      ! -iname '*.pdf' ! -iname '*.png' ! -iname '*.jpg' ! -iname '*.jpeg' \
      ! -iname '*.gif' ! -iname '*.webp' ! -iname '*.zip' \
      -print0 |
  while IFS= read -r -d '' file; do
    if grep -IqE 'Ensure[[:space:]]+t|RBAC-PR-1' "$file"; then
      printf '\n--- FILE: %s ---\n' "\${file#"$ROOT"/}"
      grep -In -i -C 5 -E 'Ensure[[:space:]]+t|RBAC-PR-1' "$file" || true
    fi
  done
} > "$OUT_FILE"

printf 'Search completed (read-only).\n'
printf 'Report saved locally: %s\n' "$OUT_FILE"
printf 'No report or repository content was uploaded.\n'
printf 'Review the report before sharing any excerpts.\n'
