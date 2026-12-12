#!/usr/bin/env bash
# Orca-Rezept "destroy": Container samt Inhalt entfernen, known_hosts-Eintrag aufräumen.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
payload="$(cat)"
name="$(resource_from_payload "$payload")"
[ -n "$name" ] || die "Keine resourceId/instanceId im Lifecycle-Payload"
if docker inspect "$name" >/dev/null 2>&1; then
  port="$(published_port "$name" || true)"
  [ -z "$port" ] || forget_host_key "$name" "$port"
  docker rm -f "$name" >/dev/null
  log "Entfernt: $name"
else
  log "Container $name existiert nicht (mehr); nichts zu tun."
fi
