#!/usr/bin/env bash
# Baut das Basis-Image (ohne Agent-Login) und schreibt es in den State.
# Von Hand ausführen; danach docker-auth.sh.
set -euo pipefail
source "$(dirname "$0")/lib.sh"

base_image="$(env_value ORCA_VM_BASE_IMAGE baseImage orca-sf-base:latest)"
repo_url="$(env_value ORCA_VM_REPO_URL repoUrl "$(git -C "$REPO_ROOT" remote get-url origin)")"
repo_ref="$(env_value ORCA_VM_REPO_REF repoRef main)"
project_root="$(env_value ORCA_VM_PROJECT_ROOT projectRoot /home/orca/software-factory)"

log "Baue $base_image ..."
docker build -t "$base_image" -f "$ORCA_VM_DIR/Dockerfile" "$ORCA_VM_DIR" >&2
docker run --rm --entrypoint bash -u orca "$base_image" -lc 'git --version && gh --version | head -1 && node --version && bun --version && claude --version' >&2

merge_state "baseImage=$base_image" "repoUrl=$repo_url" "repoRef=$repo_ref" "projectRoot=$project_root" "username=$SSH_USER"
cat "$STATE_FILE"
