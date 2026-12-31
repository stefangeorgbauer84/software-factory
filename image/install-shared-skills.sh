#!/usr/bin/env bash
# Installiert gemeinsame Skills in das Job-Image. Sie stehen damit allen angebundenen Repos und
# den VPS-Automatisierungen zur Verfügung, für Claude (~/.claude/skills) sowie Codex und Gemini (~/.agents/skills).
# Fremde Skills kommen nur von geprüften, festen Commits.
set -euo pipefail

SRC="${1:?Aufruf: install-shared-skills.sh <Ordner mit eigenen Skills>}"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

fetch() { # $1 = Repo, $2 = Commit, $3 = Ordner im Repo, $4 = Skill-Name
  git init -q "$TMP/$4"
  git -C "$TMP/$4" fetch -q --depth 1 "https://github.com/$1.git" "$2"
  git -C "$TMP/$4" checkout -q FETCH_HEAD
  test -f "$TMP/$4/$3/SKILL.md"
  mkdir -p "$TMP/out/$4"
  cp -RL "$TMP/$4/$3/." "$TMP/out/$4/"
  cp "$TMP/$4/LICENSE" "$TMP/out/$4/LICENSE"
}

mkdir -p "$TMP/out"
cp -R "$SRC/." "$TMP/out/"
fetch nextlevelbuilder/ui-ux-pro-max-skill c5bf3c9af7498dd38ffc0cf74b3c244208d42ea6 .claude/skills/ui-ux-pro-max ui-ux-pro-max
fetch mvanhorn/last30days-skill 9b89f81a79a0669066d2fcb3345424435c377040 skills/last30days last30days

# Projektregeln und das eigene Design des Repos haben Vorrang: nur auf ausdrücklichen Aufruf.
sed -i '2a disable-model-invocation: true' "$TMP/out/ui-ux-pro-max/SKILL.md"
mkdir -p "$TMP/out/ui-ux-pro-max/agents"
printf 'policy:\n  allow_implicit_invocation: false\n' > "$TMP/out/ui-ux-pro-max/agents/openai.yaml"

# Kein Browserzugriff, keine Einrichtung im Job.
sed -i 's|^description: .*|description: "Research what people and media said about a topic, company or product in the last 30 days, with sources. Only for research tasks, not for coding tasks."|' "$TMP/out/last30days/SKILL.md"
mkdir -p "$HOME/.config/last30days"
printf 'FROM_BROWSER=off\nSETUP_COMPLETE=true\n' > "$HOME/.config/last30days/.env"

for ziel in "$HOME/.claude/skills" "$HOME/.agents/skills"; do
  mkdir -p "$ziel"
  cp -R "$TMP/out/." "$ziel/"
done
