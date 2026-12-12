# Design: PROJ-1 Claude in der Factory mit Effort medium starten

**Spec:** [spec.md](spec.md)

## A) Komponenten
```
config.json (Server)
+-- efforts.claude = "medium"         neues, optionales Feld neben models
Runner (runner/)
+-- Anbieter-Regeln (providers.ts)    ermittelt den Effort je Anbieter, prüft den Wert
+-- Konfig laden (main.ts)            loggt ungültige bzw. nicht unterstützte Werte, je Meldung einmal
+-- Issue-Job und improve-Job         geben den Effort als Umgebungsvariable EFFORT an den Container
Job-Container (image/)
+-- run-agent                         liest EFFORT und gibt ihn an den Befehlsbau weiter
+-- Befehlsbau (agent-utils)          hängt nur bei Claude "--effort <stufe>" an, prüft defensiv erneut
```

## B) Datenmodell
- `efforts` ist eine Zuordnung Anbieter → Stufe, z. B. Claude → medium.
- Erlaubte Stufen: low, medium, high, xhigh, max.
- Fehlt das Feld oder der Eintrag für Claude, ändert sich nichts (Claude nutzt seine eigene Vorgabe).

Gespeichert in: `/etc/software-factory/config.json` (wird wie `models` bei jedem Durchlauf neu gelesen).

## C) Technische Entscheidungen
- **Gleicher Weg wie das Modell:** Der Effort läuft exakt wie `models` vom Runner über eine Umgebungsvariable (`EFFORT`) in den Container. Wer den Modell-Weg kennt, versteht auch diesen.
- **Prüfung im Runner (C1):** Ungültige Werte werden im Runner erkannt, geloggt und gar nicht erst an den Container gegeben. So steht der Hinweis im Runner-Log, wo der Betreiber ihn sieht.
- **Doppelte Absicherung:** Der Befehlsbau im Container ignoriert ungültige Werte zusätzlich und schreibt einen Hinweis ins Fehlerprotokoll des Laufs.
- **Nur Claude (D1):** `efforts.gemini` und `efforts.codex` werden ignoriert; der Runner loggt einmal „effort wird für <anbieter> nicht unterstützt“.
- **Auch der Verbesserungs-Lauf (B1)** bekommt den Effort, falls er mit Claude läuft.
- **Einmal loggen:** Da die Konfig bei jedem Poll neu geladen wird, merkt sich der Runner bereits gemeldete Hinweise und wiederholt sie nicht.

## D) Abhängigkeiten
- Keine neuen Pakete

## E) Backend nötig?
Nein. Es ist eine Konfig-Erweiterung des bestehenden Runners.

## Decision Log
- **Effort als eigene Umgebungsvariable EFFORT** | **Alternative:** in MODEL mit einbauen | **Abwägung:** getrennt ist klarer und ändert das bestehende Modell-Verhalten nicht (2026-12-12)
- **Log im Runner einmal pro Meldung** | **Alternative:** bei jedem Start loggen | **Abwägung:** weniger Rauschen im Log, Antwort D1 verlangt „einmal“ (2026-12-12)
