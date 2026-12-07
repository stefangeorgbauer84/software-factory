#!/usr/bin/env bash
# Gemeinsame Helfer für die Docker-SSH-Rezeptskripte. Wird per `source` geladen.
# Regel: stdout gehört nur dem finalen JSON, alles andere geht nach stderr.

ORCA_VM_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$ORCA_VM_DIR/../.." && pwd)"
STATE_FILE="${ORCA_VM_STATE_FILE:-$ORCA_VM_DIR/docker-state.json}"
SSH_DIR="$ORCA_VM_DIR/.ssh"
SSH_KEY="$SSH_DIR/id_ed25519"
KNOWN_HOSTS="${ORCA_VM_KNOWN_HOSTS:-$HOME/.ssh/known_hosts}"
SSH_USER="orca"

log() { printf '[orca-vm] %s\n' "$*" >&2; }
die() { log "FEHLER: $*"; exit 1; }

# Wert aus der State-Datei lesen (leer, wenn nicht vorhanden)
json_value() {
  [ -f "$STATE_FILE" ] || return 0
  node -e 'const fs=require("fs");const s=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const v=s[process.argv[2]];if(v!==undefined&&v!==null)process.stdout.write(String(v))' "$STATE_FILE" "$1"
}

# Auflösung: Env-Variable → State → Fallback
env_value() {
  local name="$1" key="$2" fallback="${3:-}" v
  v="${!name:-}"
  [ -n "$v" ] || v="$(json_value "$key")"
  [ -n "$v" ] || v="$fallback"
  printf '%s' "$v"
}

# Schlüssel/Werte (key=value ...) in die State-Datei mergen; nur nicht-geheime Werte!
merge_state() {
  node -e 'const fs=require("fs");const f=process.argv[1];let s={};try{s=JSON.parse(fs.readFileSync(f,"utf8"))}catch{}
    for(const kv of process.argv.slice(2)){const i=kv.indexOf("=");s[kv.slice(0,i)]=kv.slice(i+1)}
    fs.writeFileSync(f,JSON.stringify(s,null,2)+"\n");process.stderr.write(JSON.stringify(s)+"\n")' "$STATE_FILE" "$@"
}

ensure_ssh_key() {
  if [ ! -f "$SSH_KEY" ]; then
    mkdir -p "$SSH_DIR" && chmod 0700 "$SSH_DIR"
    ssh-keygen -q -t ed25519 -N '' -C 'orca-vm-software-factory' -f "$SSH_KEY" >&2
    log "Neuer SSH-Schlüssel: $SSH_KEY (gitignored)"
  fi
}

# Docker-Containername aus der Orca-Instanz-ID (bereinigt, gekürzt)
container_name_for() {
  local id="$1"
  id="$(printf '%s' "$id" | tr -c 'a-zA-Z0-9_.-' '-' | cut -c1-48)"
  printf 'orca-sf-%s' "$id"
}

published_port() {
  docker port "$1" 22/tcp 2>/dev/null | grep -m1 '^127\.0\.0\.1:' | cut -d: -f2
}

# Host-Key über vertrauenswürdiges `docker exec` lesen und für [127.0.0.1]:port eintragen.
# Ersetzt nur den Eintrag dieses Endpunkts, andere Workspaces bleiben unberührt.
record_host_key() {
  local name="$1" port="$2" key endpoint="[127.0.0.1]:$2"
  key="$(docker exec "$name" cat /etc/ssh/ssh_host_ed25519_key.pub | awk '{print $1" "$2}')"
  [ -n "$key" ] || die "Host-Key von $name nicht lesbar"
  mkdir -p "$(dirname "$KNOWN_HOSTS")"; touch "$KNOWN_HOSTS"
  ssh-keygen -R "$endpoint" -f "$KNOWN_HOSTS" >/dev/null 2>&1 || true
  rm -f "$KNOWN_HOSTS.old"
  printf '%s %s\n' "$endpoint" "$key" >> "$KNOWN_HOSTS"
}

# Eintrag nur entfernen, wenn er noch zum Host-Key dieses Containers passt
forget_host_key() {
  local name="$1" port="$2" key endpoint="[127.0.0.1]:$2"
  [ -f "$KNOWN_HOSTS" ] || return 0
  key="$(docker exec "$name" cat /etc/ssh/ssh_host_ed25519_key.pub 2>/dev/null | awk '{print $2}')" || true
  if [ -n "$key" ] && grep -F "$endpoint" "$KNOWN_HOSTS" | grep -qF "$key"; then
    ssh-keygen -R "$endpoint" -f "$KNOWN_HOSTS" >/dev/null 2>&1 || true
    rm -f "$KNOWN_HOSTS.old"
  fi
}

ssh_opts() {
  printf '%s\n' -i "$SSH_KEY" -p "$1" -o IdentitiesOnly=yes -o BatchMode=yes \
    -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$KNOWN_HOSTS" -o ConnectTimeout=5
}

wait_for_ssh() {
  local port="$1" i opts=()
  while IFS= read -r o; do opts+=("$o"); done < <(ssh_opts "$port")
  for i in $(seq 1 30); do
    ssh "${opts[@]}" "$SSH_USER@127.0.0.1" true 2>/dev/null && return 0
    sleep 1
  done
  return 1
}

# Ergebnis-JSON im SSH-Format auf stdout
emit_result() {
  local name="$1" port="$2" project_root="$3"
  node -e 'const [name,port,user,key,root]=process.argv.slice(1);
    console.log(JSON.stringify({schemaVersion:1,connection:{type:"ssh",projectRoot:root,
      target:{label:name,host:"127.0.0.1",port:Number(port),username:user,identityFile:key,identitiesOnly:true}},
      userData:{provider:"docker",resourceId:name}}))' \
    "$name" "$port" "$SSH_USER" "$SSH_KEY" "$project_root"
}

# Lifecycle-Payload (stdin) → Container-Name. Ohne recipeResult (create brach ab)
# wird der Name aus instanceId bzw. ORCA_VM_INSTANCE_ID abgeleitet.
resource_from_payload() {
  local r inst
  r="$(node -e 'let d={};try{d=JSON.parse(process.argv[1]||"{}")}catch{};process.stdout.write(d.recipeResult?.userData?.resourceId??"")' "$1")"
  if [ -z "$r" ]; then
    inst="$(node -e 'let d={};try{d=JSON.parse(process.argv[1]||"{}")}catch{};process.stdout.write(d.instanceId??"")' "$1")"
    inst="${inst:-${ORCA_VM_INSTANCE_ID:-}}"
    [ -n "$inst" ] && r="$(container_name_for "$inst")"
  fi
  printf '%s' "$r"
}
