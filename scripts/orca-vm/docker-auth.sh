#!/usr/bin/env bash
# Agent-Login einmalig ins Auth-Image einbacken (Docker-Variante des Auth-Snapshots).
#
#   ./scripts/orca-vm/docker-auth.sh start    # Auth-Container starten, Login-Befehl ausgeben
#   (du führst den Login in deinem Terminal aus)
#   ./scripts/orca-vm/docker-auth.sh commit   # Login prüfen, Image committen, Container entfernen
set -euo pipefail
source "$(dirname "$0")/lib.sh"

base_image="$(json_value baseImage)"
[ -n "$base_image" ] || die "Kein baseImage im State. Zuerst docker-base-image.sh ausführen."
auth_image="$(env_value ORCA_VM_AUTH_IMAGE authImage orca-sf-auth:latest)"
auth_name="orca-sf-auth"

case "${1:-}" in
  start)
    docker rm -f "$auth_name" >/dev/null 2>&1 || true
    docker run -d --name "$auth_name" --entrypoint sleep "$base_image" infinity >/dev/null
    log "Auth-Container läuft. Führe in deinem Terminal aus:"
    log "  docker exec -it -u orca $auth_name bash -lc 'claude auth login'"
    log "(Device-Flow: URL im Browser öffnen, Code bestätigen.) Danach: $0 commit"
    ;;
  commit)
    docker inspect "$auth_name" >/dev/null 2>&1 || die "Kein Auth-Container. Zuerst '$0 start'."
    # Exit-Code statt Textsuche: "not logged in" darf nie als Erfolg zählen
    if ! docker exec -u orca "$auth_name" bash -lc 'claude auth status' >&2; then
      die "claude ist nicht angemeldet; committe kein unangemeldetes Image."
    fi
    # Keine Host-Keys, kein Orca-Laufzeitzustand, kein Git-Token im Image
    docker exec "$auth_name" bash -c 'rm -f /etc/ssh/ssh_host_* /home/orca/.ssh/authorized_keys; rm -rf /home/orca/.config/gh /home/orca/.config/orca' >&2
    docker stop "$auth_name" >/dev/null
    docker commit \
      --change='ENTRYPOINT ["/usr/local/bin/orca-docker-ssh-entrypoint"]' \
      --change='CMD []' --change='USER root' \
      "$auth_name" "$auth_image" >&2
    docker rm -f "$auth_name" >/dev/null
    merge_state "authImage=$auth_image" "authSourceImage=$base_image"
    cat "$STATE_FILE"
    ;;
  *) die "Aufruf: $0 start|commit" ;;
esac
