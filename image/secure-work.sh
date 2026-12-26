#!/usr/bin/env bash
# Sichert nach einem Bau-Lauf ohne Ergebnis-Meldung den Arbeitsstand (Issue #8).
# Läuft in einem kurzen Container aus dem Job-Image auf demselben Job-Ordner, den der Agent benutzt hat.
# Erwartet: BRANCH, GH_TOKEN (im Container) und /work/repo. Ergebnis: /work/salvage.json für den Runner.
#
# Regeln (Antwort im Issue #8, Option 1):
# - Nur vorhandene Commits des lokalen Job-Branches werden gepusht, als Fast-Forward. Nie Force-Push.
# - Nicht committete Änderungen bleiben unangetastet im Job-Baum: kein Commit, kein add, kein Stash, kein Reset, kein Clean.
#   Sie werden nur gemeldet (git status --short und Diff-Statistik).
# - Kein anderer Branch wird gepusht. Hooks des Repos laufen nicht.
# Endet immer mit Exit-Code 0, sobald salvage.json geschrieben ist; der Runner wertet nur diese Datei aus.
set -uo pipefail

WORK="${FACTORY_WORK:-/work}"
BRANCH="${BRANCH:?BRANCH fehlt}"
OUT="$WORK/salvage.json"
MAX_LINES=40

PUSHED=false; HEAD=""; BASE=""; COMMITS=0; DIFFSTAT=""; STATUS=""; UNCOMMITTED=""; NOTE=""

write_result() {
  local tmp="$WORK/.salvage.json.tmp"
  rm -f "$tmp"
  jq -n --argjson pushed "$PUSHED" --arg branch "$BRANCH" --arg head "$HEAD" --arg base "$BASE" --argjson commits "${COMMITS:-0}" \
    --arg diffstat "$DIFFSTAT" --arg status "$STATUS" --arg uncommittedStat "$UNCOMMITTED" --arg note "$NOTE" \
    '{pushed:$pushed, branch:$branch, head:$head, base:$base, commits:$commits, diffstat:$diffstat, status:$status, uncommittedStat:$uncommittedStat, note:$note}' \
    > "$tmp" && mv -f "$tmp" "$OUT"
}
# Lange Listen kürzen: die ersten Zeilen und die Summenzeile bleiben lesbar
clip() {
  awk -v max="$MAX_LINES" '{ l[NR] = $0 } END {
    if (NR <= max) { for (i = 1; i <= NR; i++) print l[i]; exit }
    for (i = 1; i < max; i++) print l[i]; print " … (" NR - max " weitere Zeilen)"; print l[NR] }'
}
# Git ohne Hooks des Repos und ohne Rückfragen
g() { git -c core.hooksPath=/dev/null -c credential.interactive=never "$@"; }

rm -f "$OUT"
if [ ! -d "$WORK/repo/.git" ]; then
  NOTE="Kein Repo im Job-Ordner, nichts zu sichern."
  write_result; exit 0
fi
cd "$WORK/repo" || { NOTE="Repo im Job-Ordner nicht lesbar."; write_result; exit 0; }
export GIT_TERMINAL_PROMPT=0

gh auth setup-git >/dev/null 2>&1 || true

# Basis-Branch: origin/HEAD, sonst Standard-Branch laut GitHub
BASE=$(g symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null | sed 's#^origin/##')
[ -n "$BASE" ] || BASE=$(gh repo view "${REPO:-}" --json defaultBranchRef --jq .defaultBranchRef.name 2>/dev/null || true)
g fetch --quiet origin 2>/dev/null || true
BASE_REF=""
[ -n "$BASE" ] && g rev-parse --verify --quiet "refs/remotes/origin/$BASE" >/dev/null && BASE_REF="refs/remotes/origin/$BASE"

# Nicht committete Änderungen nur melden (gilt nur, wenn der Job-Branch ausgecheckt ist; sonst gehören sie nicht dazu)
CURRENT=$(g symbolic-ref --quiet --short HEAD 2>/dev/null || true)
if [ "$CURRENT" = "$BRANCH" ]; then
  STATUS=$(g status --short --untracked-files=all 2>/dev/null | clip)
  UNCOMMITTED=$(g diff --stat HEAD 2>/dev/null | clip)
fi

if ! g show-ref --verify --quiet "refs/heads/$BRANCH"; then
  NOTE="Kein lokaler Branch $BRANCH, nichts gepusht${CURRENT:+ (ausgecheckt ist $CURRENT)}."
  write_result; exit 0
fi

HEAD=$(g rev-parse "refs/heads/$BRANCH")
if [ -n "$BASE_REF" ]; then
  COMMITS=$(g rev-list --count "$BASE_REF..refs/heads/$BRANCH" 2>/dev/null || echo 0)
  DIFFSTAT=$(g diff --stat "$BASE_REF...refs/heads/$BRANCH" 2>/dev/null | clip)
fi

# Nur Fast-Forward: ein auseinandergelaufener gepushter Stand wird nie überschrieben
if PUSH_OUT=$(g push --no-verify --porcelain origin "refs/heads/$BRANCH:refs/heads/$BRANCH" 2>&1); then
  PUSHED=true
  [ "$CURRENT" = "$BRANCH" ] || NOTE="Gepusht wurde der lokale Branch $BRANCH; ausgecheckt war $CURRENT."
else
  MSG=$(printf '%s\n' "$PUSH_OUT" | grep -E '^(!|error|fatal|hint: Updates were rejected)' | head -n 3 | cut -c1-200)
  if printf '%s' "$PUSH_OUT" | grep -qE 'rejected|non-fast-forward|fetch first'; then
    NOTE="Lokaler und gepushter Stand von $BRANCH sind auseinandergelaufen, nicht gepusht (kein Force-Push). ${MSG}"
  else
    NOTE="Push fehlgeschlagen, nicht gepusht. ${MSG}"
  fi
fi
write_result
exit 0
