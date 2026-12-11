# PROJ-1: Claude in der Factory mit Effort medium starten

**Status:** Planned
**Erstellt:** 2026-12-11
**Issue:** #7

## Abhängigkeiten
- Keine

## User Stories
- Als Betreiber der Factory möchte ich Claude mit Opus auf Effort **medium** statt high laufen lassen, damit Tokens gespart werden.

## Außerhalb des Umfangs
- Änderungen an Gemini und Codex (bleiben unverändert).
- Nicht automatisch mergen, Stefan reviewt den PR.

## Akzeptanzkriterien
- [ ] AK-1: Angenommen `config.json` enthält `"efforts": { "claude": "medium" }`, wenn die Config gelesen wird, dann wird der Wert wie `models[provider]` bis zu `agentCommand` in `image/agent-utils.mjs` durchgereicht (heutiger Weg des Modells: `modelFor` in `runner/providers.ts`, dann die Umgebungsvariable `MODEL`, dann `image/run-agent.mjs`, dann `agentCommand`).
- [ ] AK-2: Angenommen `efforts` fehlt in der Config, wenn die Factory läuft, dann ändert sich das Verhalten nicht (kein `--effort` im Claude-Befehl).
- [ ] AK-3: Angenommen `agentCommand("claude", {..., model: "opus", effort: "medium"})`, wenn `.args` geprüft wird, dann enthält es `--model opus` und `--effort medium`.
- [ ] AK-4: Angenommen `agentCommand("claude", {...})` ohne `effort`, wenn `.args` geprüft wird, dann enthält es kein `--effort`.
- [ ] AK-5: Angenommen `agentCommand("gemini", {..., effort: "medium"})`, wenn `.args` geprüft wird, dann enthält es nie `--effort`. Der Codex-Befehl bleibt ebenfalls unverändert.
- [ ] AK-6: Angenommen ein Effort-Wert außerhalb von low, medium, high, xhigh, max, wenn der Claude-Befehl gebaut wird, dann wird der Wert ignoriert (kein `--effort` im Befehl) und der Vorgang geloggt.
- [ ] AK-7: Angenommen `image/run-agent.test.mjs` enthält Tests für AK-3, AK-4 und AK-5, wenn `node --test image/` ausgeführt wird, dann sind alle Tests grün.
- [ ] AK-8: Angenommen die Doku, wenn man README bzw. Konfig-Doku (z. B. `docs/multi-provider.md`) liest, dann ist das Feld `efforts` dort beschrieben.

## Edge Cases
- EC-1: Ungültiger Wert (z. B. `"ultra"`): ignorieren und loggen, kein Abbruch (siehe AK-6).
- EC-2: `efforts.gemini` oder `efforts.codex` gesetzt: siehe Offene Fragen. Der Befehl für diese Anbieter bleibt in jedem Fall ohne `--effort`.

## Technische Anforderungen
- Neues optionales Feld `efforts` in `config.json`, analog zu `models`, z. B. `"efforts": { "claude": "medium" }`. Auf dem VPS ist es in `/etc/software-factory/config.json` bereits so eingetragen.
- Für `claude` hängt `agentCommand` `--effort <level>` an, wenn ein gültiger Wert gesetzt ist. Erlaubt: low, medium, high, xhigh, max. Die Claude CLI im Job-Image (2.1.337) kennt den Schalter (von der Factory geprüft).
- Betroffene Dateien laut Factory-Prüfung: `runner/providers.ts` (`modelFor` als Vorbild), `runner/main.ts` (Übergabe an den Container, `-e MODEL=...` um Zeile 404), `image/run-agent.mjs`, `image/agent-utils.mjs`, `image/run-agent.test.mjs`, README bzw. `docs/multi-provider.md`.

## Offene Fragen
Von der Factory im Issue gestellt, vom Auftraggeber noch zu entscheiden:
- [ ] Soll auch der improve-Job (`image/improve.sh`, `runner/main.ts` um Zeile 660) den Effort bekommen?
- [ ] Wo wird ein ungültiger Wert geloggt: im Runner beim Lesen der Konfig oder im Container?
- [ ] Was passiert mit `efforts.gemini` und `efforts.codex`, falls jemand sie setzt: stillschweigend ignorieren oder loggen?

## Product Decisions
- Effort medium für Claude: spart Tokens gegenüber high (2026-12-11, laut Issue #7).
- Gemini und Codex bleiben unverändert (2026-12-11, laut Issue #7).
