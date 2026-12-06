---
name: to-factory
description: Hand an approved feature spec to the Software Factory by creating a GitHub issue with the factory label that points to the spec. Use after /write-spec, once the spec is committed and pushed.
argument-hint: "PROJ-X"
user-invocable: true
---

# An die Software Factory übergeben

Übergibt eine fertige, vom Menschen abgenommene Spec an die Software Factory.

## Schritte

1. **Spec finden:** `ls -d features/<PROJ-X>-*/` → darin muss `spec.md` liegen. Gibt es keine, abbrechen: „Für <PROJ-X> gibt es noch keine Spec. Erst `/write-spec`."

2. **Prüfen, dass die Spec auf GitHub liegt.** Die Factory liest sie vom Standard-Branch, nicht von deinem Rechner.
   - Standard-Branch: `gh repo view --json defaultBranchRef --jq .defaultBranchRef.name`
   - `git fetch origin` und prüfen, dass `spec.md` auf `origin/<standard-branch>` identisch ist: `git diff --quiet origin/<standard-branch> -- features/<ordner>/spec.md`
   - Ist sie lokal geändert, nicht committet oder nicht gepusht: dem Nutzer sagen, was fehlt, und fragen, ob du committen und pushen sollst. Nicht ungefragt pushen.

3. **Doppelte Übergabe vermeiden:** `gh issue list --label factory --state open --search "<PROJ-X> in:title" --json number,title`. Gibt es schon ein offenes Issue, dessen Link zeigen und abbrechen.

4. **Issue anlegen:**
   - Titel: `<PROJ-X>: <Feature-Name aus der Spec>`
   - Labels: `factory` und `agent:<du>`. `<du>` ist der Agent, der diesen Skill gerade ausführt: Claude Code setzt `agent:claude`, Codex `agent:codex`, Antigravity oder Gemini `agent:gemini`. Damit baut auf dem Server derselbe Anbieter, der übergeben hat. Wünscht der Nutzer ausdrücklich einen anderen Agenten, dessen Label nehmen. **Wichtig:** Vorher kurz prüfen, welche Anbieter auf dem VPS angemeldet sind (`factory logs 20` → `available`). Ist der eigene Anbieter auf dem Server noch nicht angemeldet, stattdessen einen dort verfügbaren Anbieter (z. B. `agent:codex`) wählen und den Nutzer kurz darauf hinweisen, damit das Issue nicht sofort auf `factory:failed` läuft.
   - Text:
     ```
     Spec: features/<ordner>/spec.md

     <ein Satz, worum es geht, aus den User Stories>

     **Akzeptanzkriterien (Kurzfassung):**
     - AK-1: …
     - AK-2: …

     _Die Spec ist der Vertrag. Die Factory baut danach und meldet sich hier bei Fragen._
     ```
   - Falls lokales `gh` fehlschlägt (z. B. fehlende Anmeldung oder TLS-Fehler), dieselben `gh`-Befehle mit `-R <owner/repo>` über `factory ssh 'gh ...'` ausführen.
   - Label sicherstellen (legt es an, falls im Repo noch nicht vorhanden): `gh label list --search "agent:<du>" --json name --jq '.[].name' | grep -qx "agent:<du>" || gh label create "agent:<du>" --color 5319e7 --description "Agent für die Factory"`
   - Befehl: `gh issue create --label factory --label "agent:<du>" --title "…" --body-file <datei>`
   - `features/INDEX.md` hier **nicht** ändern. Den Status pflegt ab jetzt die Factory in ihrem Branch.

5. **Rückmeldung an den Nutzer:** Issue-Link und der Hinweis, dass die Factory es innerhalb einer Minute übernimmt. Fortschritt über die Labels am Issue bzw. das Board. Den gewählten Agenten nennen; das Label `agent:<name>` lässt sich am Issue jederzeit ändern.
