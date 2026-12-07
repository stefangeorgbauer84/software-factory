#!/usr/bin/env bash
# Orca-Rezept "suspend": Container anhalten (Zustand bleibt erhalten).
set -euo pipefail
source "$(dirname "$0")/lib.sh"
payload="$(cat)"
name="$(resource_from_payload "$payload")"
[ -n "$name" ] || die "Keine resourceId/instanceId im Lifecycle-Payload"
port="$(published_port "$name" || true)"
[ -z "$port" ] || forget_host_key "$name" "$port"
docker stop "$name" >/dev/null
log "Angehalten: $name"
