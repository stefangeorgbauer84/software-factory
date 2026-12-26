#!/usr/bin/env bash
# Orca-Rezept "suspend": Container anhalten (Zustand bleibt erhalten).
set -euo pipefail
source "$(dirname "$0")/lib.sh"
payload="$(cat)"
name="$(resource_from_payload "$payload")"
[ -n "$name" ] || die "Keine resourceId/instanceId im Lifecycle-Payload"
# Host-Key und Port vor dem Stoppen merken, Eintrag erst nach erfolgreichem Stopp entfernen:
# schlägt `docker stop` fehl, bleibt der laufende Container weiter vertrauenswürdig.
port="$(published_port "$name")"
host_key="$(docker exec "$name" cat /etc/ssh/ssh_host_ed25519_key.pub 2>/dev/null | awk '{print $2}' || true)"
docker stop "$name" >/dev/null
if [ -n "$port" ] && [ -n "$host_key" ] && [ -f "$KNOWN_HOSTS" ]; then
  with_lock _forget_host_key_locked "[127.0.0.1]:$port" "$host_key"
fi
log "Angehalten: $name"
