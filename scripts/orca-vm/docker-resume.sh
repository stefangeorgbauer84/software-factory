#!/usr/bin/env bash
# Orca-Rezept "resume": Container starten und frisches Ergebnis ausgeben (Port kann sich ändern).
set -euo pipefail
source "$(dirname "$0")/lib.sh"
payload="$(cat)"
name="$(resource_from_payload "$payload")"
[ -n "$name" ] || die "Keine resourceId/instanceId im Lifecycle-Payload"
project_root="$(env_value ORCA_VM_PROJECT_ROOT projectRoot /home/orca/software-factory)"
docker start "$name" >/dev/null
port=""
for _ in $(seq 1 20); do port="$(published_port "$name")"; [ -n "$port" ] && break; sleep 0.5; done
[ -n "$port" ] || die "Kein veröffentlichter SSH-Port für $name"
record_host_key "$name" "$port"
wait_for_ssh "$port" || die "SSH auf 127.0.0.1:$port antwortet nicht"
emit_result "$name" "$port" "$project_root"
