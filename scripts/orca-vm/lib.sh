#!/usr/bin/env bash
# Gemeinsame Helfer für die Docker-SSH-Rezeptskripte. Wird per `source` geladen.
# Regel: stdout gehört nur dem finalen JSON, alles andere geht nach stderr.

ORCA_VM_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$ORCA_VM_DIR/../.." && pwd)"
# State und SSH-Schlüssel liegen pro Nutzer, nicht im Checkout: Orca führt das Rezept aus dem
# primären Checkout aus, die Einrichtung läuft evtl. in einem Worktree. So sehen beide denselben Stand.
ORCA_VM_HOME="${ORCA_VM_HOME:-${XDG_CONFIG_HOME:-$HOME/.config}/orca-software-factory}"
STATE_FILE="${ORCA_VM_STATE_FILE:-$ORCA_VM_HOME/docker-state.json}"
SSH_DIR="$ORCA_VM_HOME/ssh"
SSH_KEY="$SSH_DIR/id_ed25519"
KNOWN_HOSTS="${ORCA_VM_KNOWN_HOSTS:-$HOME/.ssh/known_hosts}"
LOCK_DIR="$ORCA_VM_HOME/lock"
SSH_USER="orca"

log() { printf '[orca-vm] %s\n' "$*" >&2; }
die() { log "FEHLER: $*"; exit 1; }

# Einfacher Lock per mkdir (atomar, ohne flock, das macOS nicht mitbringt).
# Gilt für gleichzeitige create/resume/destroy-Läufe auf diesem Rechner.
with_lock() {
  local i
  mkdir -p "$ORCA_VM_HOME"
  for i in $(seq 1 300); do
    if mkdir "$LOCK_DIR" 2>/dev/null; then
      # im if-Kontext, damit ein Fehler unter set -e den Lock nicht liegen lässt
      local rc=0
      if "$@"; then rc=0; else rc=$?; fi
      rmdir "$LOCK_DIR"
      return $rc
    fi
    sleep 0.1
  done
  die "Lock $LOCK_DIR seit 30s belegt. Hängt ein anderer Lauf? Sonst Verzeichnis entfernen."
}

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
# Eine vorhandene, aber kaputte Datei wird nicht still überschrieben.
merge_state() {
  mkdir -p "$(dirname "$STATE_FILE")"
  node -e 'const fs=require("fs");const f=process.argv[1];let s={};
    if(fs.existsSync(f)){try{s=JSON.parse(fs.readFileSync(f,"utf8"))}catch(e){console.error("[orca-vm] FEHLER: "+f+" ist kein gültiges JSON ("+e.message+"). Bitte reparieren oder löschen.");process.exit(1)}}
    for(const kv of process.argv.slice(2)){const i=kv.indexOf("=");s[kv.slice(0,i)]=kv.slice(i+1)}
    fs.writeFileSync(f+".tmp",JSON.stringify(s,null,2)+"\n");fs.renameSync(f+".tmp",f)' "$STATE_FILE" "$@"
}

_ensure_ssh_key_locked() {
  if [ ! -f "$SSH_KEY" ] || [ ! -s "$SSH_KEY.pub" ]; then
    mkdir -p "$SSH_DIR" && chmod 0700 "$SSH_DIR"
    rm -f "$SSH_KEY" "$SSH_KEY.pub"
    ssh-keygen -q -t ed25519 -N '' -C 'orca-vm-software-factory' -f "$SSH_KEY" </dev/null >&2
    log "Neuer SSH-Schlüssel: $SSH_KEY"
  fi
}
ensure_ssh_key() {
  with_lock _ensure_ssh_key_locked
  [ -s "$SSH_KEY.pub" ] || die "Öffentlicher Schlüssel $SSH_KEY.pub fehlt oder ist leer"
}

# Docker-Containername aus der Orca-Instanz-ID: lesbarer Teil plus Hash der vollen ID,
# damit sich unterschiedliche IDs nach Bereinigung/Kürzung nie einen Container teilen.
container_name_for() {
  local id="$1" clean hash
  clean="$(printf '%s' "$id" | tr -c 'a-zA-Z0-9_.-' '-' | cut -c1-40)"
  hash="$(printf '%s' "$id" | shasum -a 256 | cut -c1-8)"
  printf 'orca-sf-%s-%s' "$clean" "$hash"
}

published_port() {
  docker port "$1" 22/tcp 2>/dev/null | grep -m1 '^127\.0\.0\.1:' | cut -d: -f2 || true
}

# known_hosts per ssh-keygen -R bearbeiten, ohne eine bereits vorhandene .old-Sicherung zu löschen
_kh_remove() {
  local endpoint="$1" had_old=0
  [ -e "$KNOWN_HOSTS.old" ] && had_old=1
  ssh-keygen -R "$endpoint" -f "$KNOWN_HOSTS" >/dev/null 2>&1 || true
  [ "$had_old" -eq 1 ] || rm -f "$KNOWN_HOSTS.old"
}
_record_host_key_locked() {
  local endpoint="$1" key="$2"
  mkdir -p "$(dirname "$KNOWN_HOSTS")"; touch "$KNOWN_HOSTS"
  _kh_remove "$endpoint"
  printf '%s %s\n' "$endpoint" "$key" >> "$KNOWN_HOSTS"
}
_forget_host_key_locked() {
  local endpoint="$1" key="$2"
  grep -F "$endpoint " "$KNOWN_HOSTS" | grep -qF "$key" && _kh_remove "$endpoint"
  return 0
}

# Host-Key über vertrauenswürdiges `docker exec` lesen und für [127.0.0.1]:port eintragen.
# Ersetzt nur den Eintrag dieses Endpunkts; andere Workspaces bleiben unberührt.
record_host_key() {
  local name="$1" port="$2" key
  key="$(docker exec "$name" cat /etc/ssh/ssh_host_ed25519_key.pub 2>/dev/null | awk '{print $1" "$2}' || true)"
  [ -n "$key" ] || die "Host-Key von $name nicht lesbar"
  with_lock _record_host_key_locked "[127.0.0.1]:$port" "$key"
}

# Eintrag nur entfernen, wenn er noch zum Host-Key dieses Containers passt
forget_host_key() {
  local name="$1" port="$2" key
  [ -f "$KNOWN_HOSTS" ] || return 0
  key="$(docker exec "$name" cat /etc/ssh/ssh_host_ed25519_key.pub 2>/dev/null | awk '{print $2}' || true)"
  [ -n "$key" ] || return 0
  with_lock _forget_host_key_locked "[127.0.0.1]:$port" "$key"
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

wait_for_port() {
  local name="$1" port="" i
  for i in $(seq 1 20); do port="$(published_port "$name")"; [ -n "$port" ] && break; sleep 0.5; done
  [ -n "$port" ] || die "Kein veröffentlichter SSH-Port für $name"
  printf '%s' "$port"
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
