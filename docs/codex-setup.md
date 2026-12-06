# Factory mit Codex betreiben

Die Erweiterung im eigenen Fork unterstützt `claude` und `codex` als Agenten. Ohne `provider` bleibt Claude aktiv. Die Docker-Grenzen, Spec-Prüfung, unabhängige Abnahme und menschliches Mergen gelten für beide Anbieter.

## Konfiguration

In `/etc/software-factory/config.json` setzen:

```json
{
  "provider": "codex",
  "model": "",
  "codexAuthDir": "/etc/software-factory/codex",
  "maxParallel": 2
}
```

Die übrigen Felder der vorhandenen Konfiguration erhalten. Ein leerer Modellname verwendet die Vorgabe der installierten Codex CLI. Für ein bestimmtes Modell dessen Codex-Modellnamen eintragen; `opus` ist ein Claude-Modellname.

## Anmeldung mit ChatGPT

`setup.sh` legt `/etc/software-factory/codex` mit Rechten `700` und dem Benutzer des Agent-Containers an. Die offizielle Anmeldung direkt im Container starten:

```bash
docker run --rm -it \
  --mount type=bind,source=/etc/software-factory/codex,target=/home/pwuser/.codex \
  --entrypoint codex software-factory-job:latest login --device-auth
```

Die Browser-Freigabe selbst durchführen. Bei Bedarf die Anmeldung mit Gerätecode zuerst in den ChatGPT-Sicherheitseinstellungen erlauben. Keine Auth-Datei im Chat oder in Issues teilen. Anschließend die Dateirechte auf `600` prüfen. Der Mount ist schreibbar, damit die offizielle CLI ihre Anmeldung erneuern kann; nur Codex-Container erhalten diesen Mount. Das Auth-Verzeichnis ausschließlich für diese Factory verwenden, nicht für persönliche Konfigurationen oder Skills.

Alternativ kann ein OpenAI-API-Key als `CODEX_API_KEY` in der geschützten `secrets.env` liegen. Das verwendet API-Abrechnung. Der Runner übergibt den Wert nicht als Kommandozeilenargument. Wenn dieser Key gesetzt ist, wird der ChatGPT-Auth-Mount nicht verwendet.

Die GitHub-CLI benötigt unabhängig davon eine Anmeldung mit `project`-Scope. Danach:

```bash
systemctl restart software-factory
journalctl -u software-factory -n 30 --no-pager
```

## Protokolle und Updates

Der CLI-Adapter schreibt `agent.jsonl`, `agent.raw.jsonl` und `agent.err` in den jeweiligen Job-Ordner. Zugangsdaten werden vor dem Schreiben bereinigt. Fehlende Abschlussereignisse oder CLI-Fehler gelten nicht als Erfolg. Nicht von der CLI gemeldete Kosten bleiben unbekannt. Für bereits vorhandene Jobs liest der Runner auch alte `claude.jsonl`- und `claude.err`-Dateien.

Die Codex-Version ist im Dockerfile festgeschrieben. Nach einem Versionswechsel die Tests und einen Container-Smoke-Test ausführen. Die Änderungen liegen auf dem Branch `codex/codex-provider`; dieser ist im persönlichen Fork auch der Standardbranch, damit Verbesserungs-PRs auf dem Codex-fähigen Stand aufsetzen. Server-Updates müssen diesen Branch verwenden, solange Upstream die Erweiterung nicht enthält.

```bash
node --test runner/*.test.ts image/*.test.mjs
```

Offizielle Dokumentation: [Nicht interaktive Ausführung](https://learn.chatgpt.com/docs/non-interactive-mode), [Anmeldung auf Geräten ohne Browser](https://learn.chatgpt.com/docs/auth#login-on-headless-devices).
