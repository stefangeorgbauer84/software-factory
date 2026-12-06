# Drei Agenten: Claude, Codex, Gemini

Der Runner kennt drei Anbieter. `provider` in `/etc/software-factory/config.json` ist der Standard; jedes Issue kann ihn mit einem Label überschreiben:

| Label | Agent im Container |
|---|---|
| `agent:claude` | Claude Code |
| `agent:codex` | Codex CLI |
| `agent:gemini` | Gemini CLI (Google, gleiche Modellfamilie wie Antigravity) |

Ohne Label gilt `provider`. Unbekannte `agent:`-Labels werden ignoriert. Mehrere verschiedene `agent:`-Labels setzen das Issue auf `failed` mit Hinweis. Das Label wird in jeder Phase neu gelesen: Wer es zwischen Prüfung und Bau ändert, lässt Bau und Abnahme bewusst mit dem neuen Agenten laufen.

`/to-factory` setzt das Label automatisch auf den übergebenden Agenten (Claude Code `agent:claude`, Codex `agent:codex`, Antigravity `agent:gemini`). Der Verbesserungs-Lauf nutzt immer den Standard-Anbieter.

Antigravity selbst ist eine IDE ohne Kommandozeilenmodus und läuft deshalb lokal (Specs schreiben, Board steuern). Auf dem Server übernimmt die Gemini CLI diese Rolle.

## Konfiguration

```json
{
  "provider": "codex",
  "model": "",
  "models": { "claude": "opus", "gemini": "" },
  "codexAuthDir": "/etc/software-factory/codex",
  "geminiAuthDir": "/etc/software-factory/gemini"
}
```

`model` gilt nur für den Standard-Anbieter, `models.<anbieter>` für alle. Leer heißt: Vorgabe der jeweiligen CLI. Ohne Angabe nimmt Claude `opus`.

Beim Start schreibt der Runner `available` ins Protokoll, also welche Anbieter angemeldet sind. Fehlt die Anmeldung für einen per Label gewählten Anbieter, setzt die Factory das Issue auf `failed` und erklärt es im Kommentar. Nach Label-Korrektur oder Anmeldung genügt ein Kommentar für den neuen Versuch.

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
