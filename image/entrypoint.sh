#!/usr/bin/env bash
# Startet einen Factory-Job: Repo holen, Branch auschecken, Claude Code mit Playbook laufen lassen.
# Erwartet: REPO, ISSUE, BRANCH, MODEL, (optional EFFORT), WORKFLOW, GH_TOKEN, CLAUDE_CODE_OAUTH_TOKEN (oder ANTHROPIC_API_KEY)
# und /work/prompt.md (vom Runner geschrieben).
set -euo pipefail

log() { echo "[factory] $*"; }

# Pfade nur für Tests überschreibbar; im Container gelten immer /work und /factory.
WORK="${FACTORY_WORK:-/work}"
FACTORY_DIR="${FACTORY_DIR:-/factory}"
SCRIPT_DIR=$(dirname "$(readlink -f "$0")")

# Lauf-Protokoll für den Runner: welcher Lauf (FACTORY_RUN_ID) bis zu welchem Schritt kam und wie er endete.
# Fehlerausgaben vor dem Agentenstart landen in entrypoint.err, damit der Runner bei einem Abbruch
# die Meldung genau dieses Laufs zeigt und keine Logs eines früheren Agenten-Laufs.
RUN_ID=$(printf '%s' "${FACTORY_RUN_ID:-}" | tr -cd 'A-Za-z0-9-' | cut -c1-64)
STAGE=start
write_state() { # $1 = Exit-Code oder null
  local tmp="$WORK/.entrypoint.json.tmp"
  rm -f "$tmp"
  printf '{"run":"%s","stage":"%s","exitCode":%s}\n' "$RUN_ID" "$STAGE" "$1" > "$tmp" && mv -f "$tmp" "$WORK/entrypoint.json"
}
stage() { STAGE=$1; write_state null; }
on_exit() {
  local code=$?
  write_state "$code" || true
  if [ "$code" -ne 0 ] && [ "$STAGE" != agent ]; then
    exec 2>&3
    echo "[factory] Abbruch vor dem Start des Agenten (Schritt: $STAGE, Exit-Code $code):" >&2
    tail -c 2000 "$WORK/entrypoint.err" >&2 || true
  fi
}
rm -f "$WORK/entrypoint.json" "$WORK/entrypoint.err"
(umask 077 && : > "$WORK/entrypoint.err")
exec 3>&2 2>>"$WORK/entrypoint.err"
trap on_exit EXIT
stage start

: "${REPO:?}" "${ISSUE:?}" "${BRANCH:?}"
MODEL="${MODEL-}"
if [ "${AGENT_PROVIDER:-claude}" = "claude" ] && [ -z "$MODEL" ]; then MODEL=opus; fi
export MODEL
export PHASE="${PHASE:-build}"   # check = prüfen, build = entwickeln, accept = unabhängige Abnahme
WORKFLOW="${WORKFLOW:-starter-kit}"

stage auth
gh auth setup-git >/dev/null
GH_LOGIN=$(gh api user --jq .login)
GH_ID=$(gh api user --jq .id)
git config --global user.name "$GH_LOGIN (Software Factory)"
git config --global user.email "${GH_ID}+${GH_LOGIN}@users.noreply.github.com"
git config --global init.defaultBranch main

cd "$WORK"
if [ ! -d repo/.git ]; then
  stage clone
  log "Klone $REPO"
  gh repo clone "$REPO" repo -- --quiet
fi
cd repo
stage fetch
git fetch --quiet origin
DEFAULT_BRANCH=$(gh repo view "$REPO" --json defaultBranchRef --jq .defaultBranchRef.name)
# Branchwahl: vorhandene Arbeit eines früheren Laufs bleibt erhalten (siehe checkout-branch.sh)
stage checkout
bash "$SCRIPT_DIR/checkout-branch.sh" "$BRANCH" "$DEFAULT_BRANCH" "$PHASE"

# Abhängigkeiten installieren (zum Entwickeln und für die Abnahme nötig)
stage setup
if [ "$PHASE" != "check" ] && [ -f .factory/setup.json ]; then
  INSTALL=$(jq -r '.install // empty' .factory/setup.json)
  if [ -n "$INSTALL" ]; then
    log "Setup: $INSTALL"
    bash -lc "$INSTALL" > "$WORK/setup.log" 2>&1 || log "Setup fehlgeschlagen (siehe /work/setup.log), der Agent kümmert sich"
  fi
fi

export FACTORY_DEFAULT_BRANCH="$DEFAULT_BRANCH"
# Ab hier gehören Fehlerausgaben dem Agenten (run-agent.mjs schreibt agent.err)
exec 2>&3
stage agent
log "Starte ${AGENT_PROVIDER:-claude} ($MODEL${EFFORT:+, Effort: $EFFORT}, Phase: $PHASE, Workflow: $WORKFLOW) für $REPO#$ISSUE auf $BRANCH"
set +e
node "$FACTORY_DIR/run-agent.mjs" "$FACTORY_DIR/playbook.md" "$WORK/prompt.md"
CODE=$?
set -e
log "Agent beendet mit Exit-Code $CODE"
exit $CODE
