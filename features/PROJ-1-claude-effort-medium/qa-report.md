# QA-Bericht: PROJ-1 Claude in der Factory mit Effort medium starten

**Spec:** [spec.md](spec.md) · **Design:** [design.md](design.md) · **Datum:** 2026-12-12

## Automatische Checks
- `node --test runner/*.test.ts image/*.test.mjs`: 80 Tests, alle grün
- `node --test image/`: 30 Tests, alle grün
- Shell-Syntax (`bash -n` für image/*.sh, image/bin/*): ok

## Akzeptanzkriterien
| AK | Ergebnis | Nachweis |
|----|----------|----------|
| AK-1 Weg Config → agentCommand | ✅ | `effortFor` (providers.ts) → `-e EFFORT=…` im Issue- und improve-Container → `run-agent.mjs` → `agentCommand`. Test „launch gibt den Claude-Effort als EFFORT an den Container …“; echter Lauf von run-agent.mjs mit Fake-`claude`: `EFFORT=medium` ergibt `--model opus --effort medium` |
| AK-2 ohne `efforts` keine Änderung | ✅ | Runner setzt `EFFORT=` (leer), Claude-Befehl ohne `--effort` (Test + echter Lauf) |
| AK-3 `--model opus` und `--effort medium` | ✅ | run-agent.test.mjs „Claude bekommt --effort nur mit gültigem Wert …“ |
| AK-4 ohne effort kein `--effort` | ✅ | wie oben |
| AK-5 Gemini/Codex nie `--effort`, Befehl unverändert | ✅ | Befehl mit und ohne effort identisch (deepEqual) |
| AK-6 ungültiger Wert ignoriert und geloggt | ✅ | Runner: `config:warning` einmal (Test „loadConfig loggt … genau einmal“), Wert wird nicht weitergegeben; Container: Hinweis in agent.err (echter Lauf mit `EFFORT=ultra`) |
| AK-7 Tests in run-agent.test.mjs grün | ✅ | siehe Checks |
| AK-8 Doku | ✅ | `docs/multi-provider.md` (Beispiel + Beschreibung), `factory.config.example.json` |

## Edge Cases
- EC-1 `"ultra"`: ignoriert, geloggt, kein Abbruch ✅
- EC-2 `efforts.gemini`/`efforts.codex`: ignoriert, einmal im Runner geloggt („effort wird für <anbieter> nicht unterstützt“) ✅
- Zusätzlich: Groß-/Kleinschreibung (`"Medium"`), Nicht-String-Werte, unbekannter Anbieter, `efforts` kein Objekt → ignoriert und geloggt ✅

## Sicherheit
- Der Wert landet nur als festes Element in einem Argument-Array (kein Shell-Aufruf); durch die Whitelist gelangen nur die fünf Stufen in den Befehl. Keine neuen Geheimnisse, keine neuen Mounts.

## Nicht getestet
- Echter Claude-Lauf im Job-Image mit `--effort` (kein Docker/Token in dieser Umgebung). Die Factory-Prüfung hat bestätigt, dass Claude CLI 2.1.337 den Schalter kennt.
- improve-Job: kein automatischer Test (Funktion nicht exportiert); gleiche Ein-Zeilen-Änderung wie beim Issue-Job, per Code-Review geprüft.

## Bugs
Keine.

## Entscheidung
**READY**
