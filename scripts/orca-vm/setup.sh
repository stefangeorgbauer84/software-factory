#!/usr/bin/env bash
# orca.yaml scripts.setup: bereitet einen neuen Workspace vor (lokal oder im Container).
# Das Repo hat keine Paketabhängigkeiten; geprüft wird, ob die Werkzeuge für
# Runner-Tests (node --test, Node >= 22.6) und factory-stats (bun) vorhanden sind.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

fail=0
need() { command -v "$1" >/dev/null 2>&1 || { echo "setup: '$1' fehlt ($2)" >&2; fail=1; }; }
need git "Versionsverwaltung"
need node "Runner-Tests: node --test runner/*.test.ts"
need gh "GitHub-Issues/PRs der Factory"
command -v bun >/dev/null 2>&1 || echo "setup: Hinweis: 'bun' fehlt, nur für scripts/factory-stats.ts nötig" >&2

if command -v node >/dev/null 2>&1; then
  node -e 'const [a,b]=process.versions.node.split(".").map(Number);if(a<22||(a===22&&b<6)){console.error("setup: Node "+process.version+" zu alt, benötigt >= 22.6 (TypeScript-Stripping für runner/*.test.ts)");process.exit(1)}' || fail=1
fi
[ "$fail" -eq 0 ] || exit 1

# Ausführbar-Bits sicherstellen (falls ein Checkout sie verliert)
chmod +x setup.sh scripts/*.sh scripts/orca-vm/*.sh image/*.sh image/bin/* 2>/dev/null || true
echo "setup: ok (node $(node --version), git $(git --version | awk '{print $3}'))"
