#!/usr/bin/env bash
# Orca-Rezept "create": ein Container pro Workspace, Ausgabe im SSH-Format.
# Idempotent pro ORCA_VM_INSTANCE_ID: ein vorhandener Container wird wiederverwendet.
set -euo pipefail
source "$(dirname "$0")/lib.sh"

auth_image="$(json_value authImage)"
[ -n "$auth_image" ] || die "Kein authImage im State. Erst docker-base-image.sh, dann docker-auth.sh start/commit."
docker image inspect "$auth_image" >/dev/null 2>&1 || die "Image $auth_image fehlt lokal. docker-auth.sh erneut ausführen."
repo_url="$(env_value ORCA_VM_REPO_URL repoUrl)"
[ -n "$repo_url" ] || die "Keine Repo-URL (repoUrl im State $STATE_FILE oder ORCA_VM_REPO_URL). docker-base-image.sh erneut ausführen."
repo_ref="$(env_value ORCA_VM_REPO_REF repoRef main)"
project_root="$(env_value ORCA_VM_PROJECT_ROOT projectRoot /home/orca/software-factory)"
instance="${ORCA_VM_INSTANCE_ID:-manual-$(date +%s)}"
name="$(container_name_for "$instance")"

ensure_ssh_key
created_now=0
if ! docker inspect "$name" >/dev/null 2>&1; then
  docker run -d --name "$name" --hostname "$name" \
    --label orca.recipe="${ORCA_RECIPE_ID:-software-factory-docker}" --label orca.instance="$instance" \
    -p 127.0.0.1::22 -e "ORCA_SSH_PUBLIC_KEY=$(cat "$SSH_KEY.pub")" "$auth_image" >/dev/null
  created_now=1
  # Bei Fehlern den frisch erstellten Container wieder entfernen
  trap 'rc=$?; if [ $rc -ne 0 ] && [ $created_now -eq 1 ]; then docker logs "$name" >&2 2>&1 || true; docker rm -f "$name" >/dev/null 2>&1 || true; fi' EXIT
else
  docker start "$name" >/dev/null
fi

port="$(wait_for_port "$name")"
for _ in $(seq 1 20); do docker exec "$name" test -s /etc/ssh/ssh_host_ed25519_key.pub && break; sleep 0.5; done
record_host_key "$name" "$port"
wait_for_ssh "$port" || die "SSH auf 127.0.0.1:$port antwortet nicht"

# Git-Zugang: Token nur über stdin in den gh-Login des Containers, nie in eine Datei im Repo
token="${GH_TOKEN:-${GITHUB_TOKEN:-$(gh auth token 2>/dev/null || true)}}"
[ -n "$token" ] || die "Kein Git-Token (GH_TOKEN, GITHUB_TOKEN oder 'gh auth login' lokal)."
printf '%s\n' "$token" | docker exec -i -u orca "$name" bash -lc 'gh auth login --hostname github.com --git-protocol https --with-token && gh auth setup-git' >&2
unset token

# Git-Identität vom Desktop übernehmen (bleibt im lokalen Container)
git_name="$(git -C "$REPO_ROOT" config user.name || true)"
git_email="$(git -C "$REPO_ROOT" config user.email || true)"
docker exec -u orca -e GN="$git_name" -e GE="$git_email" "$name" bash -c \
  '[ -z "$GN" ] || git config --global user.name "$GN"; [ -z "$GE" ] || git config --global user.email "$GE"' >&2

# Repo bereitstellen; Orca legt darin den Workspace-Worktree an.
# Nur ein frischer Klon wird auf repoRef gesetzt; ein vorhandener Klon (erneutes create für
# dieselbe Instanz) wird nur gefetcht, damit lokale Commits und Änderungen erhalten bleiben.
docker exec -u orca -e PR="$project_root" -e RU="$repo_url" -e RR="$repo_ref" "$name" bash -lc '
  set -euo pipefail; export GIT_TERMINAL_PROMPT=0
  if [ -d "$PR/.git" ]; then
    git -C "$PR" fetch --quiet origin
  else
    git clone --quiet "$RU" "$PR"
    cd "$PR" && git fetch --quiet origin "$RR" && git checkout --quiet -B "$RR" FETCH_HEAD
  fi
  git -C "$PR" log -1 --format="Repo bereit: %h %s"' >&2

created_now=0
emit_result "$name" "$port" "$project_root"
