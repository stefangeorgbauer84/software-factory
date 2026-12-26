# Drei Agenten: Claude, Codex, Gemini

Der Runner kennt drei Anbieter. `providerOrder` (oder rückwärtskompatibel `provider`) in `/etc/software-factory/config.json` legt den Standard und die automatische Fallback-Reihenfolge fest; jedes Issue kann den Anbieter mit einem Label festpinnen:

| Label | Agent im Container |
|---|---|
| `agent:claude` | Claude Code |
| `agent:codex` | Codex CLI |
| `agent:gemini` | Gemini CLI (Google, gleiche Modellfamilie wie Antigravity) |

Ohne Label gilt `providerOrder` (bzw. `[provider]` oder `["claude"]`). Beim Start wählt der Runner den ersten in `providerOrder` konfigurierten Anbieter, dessen Anmeldung auf dem Server vorhanden ist. Unbekannte `agent:`-Labels werden ignoriert. Mehrere verschiedene `agent:`-Labels setzen das Issue auf `failed` mit Hinweis. Ein explizites `agent:<name>`-Label pinnt das Issue fest an diesen Anbieter und wechselt bei Quota-Fehlern **nicht** automatisch auf einen anderen Anbieter. Das Label wird in jeder Phase neu gelesen: Wer es zwischen Prüfung und Bau ändert, lässt Bau und Abnahme bewusst mit dem neuen Agenten laufen.

`/to-factory` setzt das Label automatisch auf den übergebenden Agenten (Claude Code `agent:claude`, Codex `agent:codex`, Antigravity `agent:gemini`). Der Verbesserungs-Lauf nutzt den ersten angemeldeten Anbieter aus `providerOrder`.

Antigravity selbst ist eine IDE ohne Kommandozeilenmodus und läuft deshalb lokal (Specs schreiben, Board steuern). Auf dem Server übernimmt die Gemini CLI diese Rolle.

## Konfiguration & automatisches Fallback (`providerOrder`)

```json
{
  "providerOrder": ["gemini", "claude", "codex"],
  "model": "opus",
  "models": {
    "gemini": "gemini-4-neon",
    "claude": "opus",
    "codex": ""
  },
  "efforts": {
    "claude": "medium"
  },
  "codexAuthDir": "/etc/software-factory/codex",
  "geminiAuthDir": "/etc/software-factory/gemini"
}
```

- `providerOrder`: optionale, nicht-leere Liste aus `claude`, `codex`, `gemini` ohne Duplikate. Das erste Element ist der Standard-Anbieter (`provider` wird bei gesetztem `providerOrder` davon abgelöst; ohne `providerOrder` gilt weiterhin `[provider ?? "claude"]`).
- `models.<anbieter>`: Modell je Anbieter; `model` gilt nur für den Standard-Anbieter. Leer heißt: Vorgabe der jeweiligen CLI. Ohne Angabe nimmt Claude `opus`.
- `efforts.<anbieter>`: optionaler Effort je Anbieter, analog zu `models`. Erlaubt sind `low`, `medium`, `high`, `xhigh`, `max`. Nur Claude unterstützt ihn: Der Claude-Befehl bekommt dann `--effort <stufe>` (für Issue-Läufe und den Verbesserungs-Lauf). Ohne Eintrag gilt die Vorgabe der Claude CLI. Ungültige Werte gibt der Runner nicht weiter und schreibt einmal `config:warning` ins Protokoll; `efforts.gemini` und `efforts.codex` werden ignoriert und ebenfalls einmal geloggt.
- `phaseModels.<phase>` überschreibt das Modell für `check`, `build` oder `accept`, entweder als String für alle Anbieter oder als Zuordnung je Anbieter. Fehlt für den Anbieter ein Eintrag, gilt `models` bzw. `model`.
- `phaseEfforts.<phase>` überschreibt den Anbieter-Effort für den Issue-Lauf. Claude erhält `--effort`, Codex den entsprechenden `model_reasoning_effort` (`max` wird zu `xhigh`), Gemini ignoriert den Wert. Ohne Phasenwert gilt `efforts.<anbieter>`. Der Verbesserungs-Lauf verwendet ausschließlich `efforts`.
- `providerOrder`, `models` und `efforts` werden bei jedem Poll-Durchlauf neu aus `config.json` geladen (Hot-Reload ohne Neustart).
- **Automatisches Fallback:** Scheitert ein Lauf ohne explizites `agent:<name>`-Label an einem Quota-, Credit-, Rate-Limit- oder Auth-/Client-Fehler (z. B. `out of credits`, `Quota exceeded`, `free_tier_requests`, `limit: 0`, `Status: 429`, `RESOURCE_EXHAUSTED`, `insufficient_quota`, `credit balance`, `rate limit`, `usage limit`, `client is no longer supported`), startet der Runner die Phase sofort mit dem nächsten angemeldeten und noch nicht versuchten Anbieter aus `providerOrder` neu. Nicht angemeldete Anbieter werden übersprungen.
- Jeder Fallback wird als strukturiertes Ereignis `job:fallback` (`repo`, `issue`, `phase`, `from`, `to`, `reason`) geloggt; während des Fallbacks werden keine überflüssigen Zwischen-Fehlerkommentare im Issue gepostet.
- Sind alle verfügbaren Anbieter in `providerOrder` erschöpft, wird das Issue wie gewohnt auf `failed` gesetzt und listet alle versuchten Anbieter im Fehlerkommentar.

Beim Start schreibt der Runner `providerOrder` und `available` ins Protokoll, also welche Anbieter angemeldet sind. Fehlt die Anmeldung für einen per Label gewählten Anbieter (oder für alle Anbieter in `providerOrder`), setzt die Factory das Issue auf `failed` und erklärt es im Kommentar. Nach Label-Korrektur oder Anmeldung genügt ein Kommentar für den neuen Versuch.

## Anmeldungen (Zugangsdaten nie im Chat oder in Issues teilen)

**Claude:** lokal `claude setup-token` ausführen, das Ergebnis selbst als `CLAUDE_CODE_OAUTH_TOKEN=<token>` in `/etc/software-factory/secrets.env` eintragen.

**Codex:** siehe `docs/codex-setup.md`.

**Gemini**, eine der beiden Varianten:

- API-Key aus Google AI Studio als `GEMINI_API_KEY=<key>` in `secrets.env` (API-Abrechnung).
- Google-Konto: Anmeldung direkt im Container, Browser-Freigabe selbst durchführen:

  ```bash
  docker run --rm -it \
    --mount type=bind,source=/etc/software-factory/gemini,target=/home/pwuser/.gemini \
    --entrypoint gemini software-factory-job:latest
  ```

  Im Dialog „Login with Google“ wählen, danach mit `/quit` beenden. Prüfen: `oauth_creds.json` vorhanden, Rechte `600`, Verzeichnis `700`.

Danach `systemctl restart software-factory` und im Journal beim Ereignis `runner:started` das Feld `available` prüfen.

## Technik

- Gemini bekommt Playbook und Auftrag über stdin. Die CLI hat kein angehängtes Systemprompt, und `GEMINI_SYSTEM_MD` würde das eingebaute komplett ersetzen. Sie läuft mit `--approval-mode yolo --skip-trust --output-format stream-json`. Die Docker-Grenzen bleiben die Sandbox.
- Erfolg nur bei `result`-Ereignis mit `status: "success"` und Exit-Code 0. Kosten bleiben unbekannt.
- Das Gemini-Auth-Verzeichnis wird nur lesend unter `/factory/gemini-auth` eingehängt. Jeder Job kopiert ausschließlich `oauth_creds.json` in ein frisches `~/.gemini`, damit kein Job Einstellungen oder Erweiterungen für spätere Jobs hinterlegen kann. Die Anmeldedatei selbst ist im Container lesbar (wie bei Codex). Wer das vermeiden will, nimmt `GEMINI_API_KEY` mit eigenem Budget.
- `--skip-trust` ist nötig, weil Gemini in nicht vertrauten Ordnern keinen YOLO-Modus erlaubt. Repo-eigene `.gemini`-Einstellungen werden damit geladen; sie können aber nichts, was der Agent mit Shell-Zugriff im selben Container nicht ohnehin kann.
- Workflow-Skills landen für Codex und Gemini in `~/.agents/skills`, nicht im Auth-Mount.
- Die Gemini-CLI-Version ist im Dockerfile festgelegt (`GEMINI_CLI_VERSION`).

Tests: `node --test runner/*.test.ts image/*.test.mjs`
