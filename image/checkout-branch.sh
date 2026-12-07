#!/usr/bin/env bash
# Wählt im aktuellen Repo den Job-Branch aus, ohne vorhandene Arbeit zu verlieren.
# Aufruf: checkout-branch.sh <job-branch> <basis-branch> <phase>   (nach `git fetch origin`)
#
# Regeln (Issue #4):
# - Abnahme (accept): immer genau der gepushte Stand, Reste früherer Läufe werden verworfen (wie bisher).
# - Schmutziger Baum: nur erlaubt, wenn genau der Job-Branch ausgecheckt ist; dann bleibt alles, wie es ist.
#   Sonst Stopp mit Fehlermeldung. Kein Reset, kein Clean, kein Stash, kein WIP-Commit.
# - Sauberer Baum: vorhandenen lokalen Job-Branch übernehmen (inkl. ungepushter Commits), nur vorspulen,
#   wenn der gepushte Stand weiter ist. Auseinandergelaufene Stände: Stopp.
# - Kein lokaler Job-Branch: gepushten Job-Branch übernehmen, sonst neu von der Basis.
# - Unklare Zuordnung stoppt immer, auch bei sauberem Baum: detached HEAD (eigene Commits wären danach nur noch
#   übers Reflog erreichbar) sowie laufende Merge-/Rebase-/Cherry-Pick-/Revert-/Bisect-Vorgänge.
# - Ob der Job-Branch gepusht ist, entscheidet `git ls-remote`: nur Exit-Code 2 (kein Treffer) heißt „nicht gepusht“.
#   Jeder andere Fehler (z. B. 128) stoppt, statt einen gepushten Stand zu übersehen.
# Exit-Code 3 = bewusst gestoppt, nichts verändert.
set -euo pipefail

BRANCH="${1:?Job-Branch fehlt}"
BASE="${2:?Basis-Branch fehlt}"
PHASE="${3:-build}"

log() { echo "[factory] $*"; }
stop() { echo "[factory] Fehler beim Auswählen des Branches: $*" >&2; exit 3; }

has_ref() { git show-ref --verify --quiet "$1"; }
REMOTE_REF="refs/remotes/origin/$BRANCH"

# Gibt es den Job-Branch auf origin? Einmal fragen, Fehler nicht als „gibt es nicht“ deuten.
set +e
LS_OUT=$(git ls-remote --exit-code origin "refs/heads/$BRANCH" 2>&1)
LS_CODE=$?
set -e
case "$LS_CODE" in
  0)
    REMOTE=yes
    has_ref "$REMOTE_REF" || stop "\"$BRANCH\" ist auf origin vorhanden, wurde aber nicht geholt (origin/$BRANCH fehlt lokal). Nichts verändert."
    ;;
  2) REMOTE=no ;;
  *)
    LS_MSG=$(printf '%s\n' "$LS_OUT" | tail -n 3 | cut -c1-300)
    stop "Konnte nicht prüfen, ob \"$BRANCH\" auf origin existiert (git ls-remote, Exit-Code $LS_CODE: ${LS_MSG:-keine Ausgabe}). Ohne diese Auskunft könnte ein gepushter Stand übersehen werden, deshalb wurde nichts verändert."
    ;;
esac
remote_exists() { [ "$REMOTE" = yes ]; }

if [ "$PHASE" = "accept" ]; then
  # Die Abnahme startet immer mit genau dem gepushten Stand, ohne Reste früherer Läufe
  if remote_exists; then
    git checkout --quiet -B "$BRANCH" "origin/$BRANCH"
    git reset --quiet --hard "origin/$BRANCH" && git clean -ffdxq
  else
    git checkout --quiet -B "$BRANCH" "origin/$BASE"
  fi
  exit 0
fi

# Laufender Git-Vorgang: Zuordnung unklar, unabhängig davon, ob der Baum sauber aussieht
for OP in MERGE_HEAD:Merge CHERRY_PICK_HEAD:Cherry-Pick REVERT_HEAD:Revert rebase-merge:Rebase rebase-apply:Rebase/am BISECT_LOG:Bisect; do
  if [ -e "$(git rev-parse --git-path "${OP%%:*}")" ]; then
    stop "Im Repo läuft noch ein ${OP#*:}-Vorgang eines früheren Laufs. Die Zuordnung ist unklar, deshalb wurde nichts verändert (kein Abbruch des Vorgangs, kein Reset, kein Clean, kein Stash). Ein Mensch muss ihn abschließen oder abbrechen."
  fi
done

CURRENT=$(git symbolic-ref --quiet --short HEAD 2>/dev/null || true)
DIRTY=$(git status --porcelain --untracked-files=all)

if [ -z "$CURRENT" ]; then
  stop "Es ist kein Branch ausgecheckt (detached HEAD auf $(git rev-parse --short HEAD 2>/dev/null || echo unbekannt)), erwartet war \"$BRANCH\". Commits auf diesem Stand gehören zu keinem Branch und wären nach einem Wechsel nur noch übers Reflog erreichbar. Die Zuordnung ist unklar, deshalb wurde nichts verändert. Ein Mensch muss den Stand einem Branch zuordnen."
fi

if [ -n "$DIRTY" ]; then
  if [ "$CURRENT" != "$BRANCH" ]; then
    stop "Der Arbeitsbaum enthält ungesicherte Änderungen auf Branch \"$CURRENT\", erwartet war \"$BRANCH\". Die Zuordnung ist unklar, deshalb wurde nichts verändert (kein Reset, kein Clean, kein Stash). Ein Mensch muss die Änderungen sichten und sichern oder verwerfen."
  fi
  COUNT=$(printf '%s\n' "$DIRTY" | wc -l | tr -d ' ')
  log "Übernehme $BRANCH mit $COUNT ungesicherten Änderungen aus dem vorigen Lauf (unverändert)."
  if remote_exists && ! git merge-base --is-ancestor "origin/$BRANCH" HEAD; then
    log "Hinweis: Der gepushte Stand von $BRANCH enthält Commits, die lokal fehlen. Nicht automatisch zusammengeführt."
  fi
  exit 0
fi

if has_ref "refs/heads/$BRANCH"; then
  [ "$CURRENT" = "$BRANCH" ] || git checkout --quiet "$BRANCH"
  if remote_exists; then
    if git merge-base --is-ancestor HEAD "origin/$BRANCH"; then
      git merge --quiet --ff-only "origin/$BRANCH"
    elif ! git merge-base --is-ancestor "origin/$BRANCH" HEAD; then
      stop "Lokaler und gepushter Stand von \"$BRANCH\" sind auseinandergelaufen ($(git rev-parse --short HEAD) lokal, $(git rev-parse --short "origin/$BRANCH") gepusht). Nichts verändert; ein Mensch muss entscheiden, welcher Stand gilt."
    fi
  fi
  AHEAD=$(git rev-list --count "$(remote_exists && echo "origin/$BRANCH" || echo "origin/$BASE")..HEAD")
  log "Übernehme vorhandenen lokalen Branch $BRANCH ($AHEAD Commits vor dem Remote-Stand)."
elif remote_exists; then
  git checkout --quiet -b "$BRANCH" "origin/$BRANCH"
else
  git checkout --quiet -b "$BRANCH" "origin/$BASE"
fi
