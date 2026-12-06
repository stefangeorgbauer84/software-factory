# 0001 — Codex als wählbarer Factory-Agent

**Date:** 2026-12-05
**Status:** Accepted

## Context

Die offizielle Factory ruft ausschließlich Claude Code auf. Der eigene VPS soll zunächst Codex verwenden und später weitere Anbieter unterstützen. Issue-Steuerung, unabhängige Abnahme, Containergrenzen und menschliches Mergen bleiben dieselben.

## Decision

Der bestehende Runner erhält eine explizite Providerwahl zwischen `claude` und `codex`. Ein gemeinsamer CLI-Adapter liefert ein einheitliches Ergebnisprotokoll. Claude bleibt der Standard für unveränderte Konfigurationen. Codex läuft als unveränderte offizielle CLI in den vorhandenen Job-Containern; sein Auth-Verzeichnis wird ausschließlich an Codex-Jobs übergeben. Neue Job-Protokolle heißen `agent.jsonl` und `agent.err`; der Runner kann noch vorhandene Claude-Protokolle lesen.

Im persönlichen GitHub-Fork ist `codex/codex-provider` auch der Standardbranch. Damit basieren `factory-improve` und die daraus entstehenden Pull Requests auf demselben Stand wie der laufende Server. `factory-rollout` aktualisiert den auf dem VPS ausgecheckten und verfolgten Branch.

## Consequences

Codex verwendet dieselben Abnahme- und Prüfregeln wie Claude. Die Anmeldung und die Modellnamen sind anbieterspezifisch. Der Fork muss die Providererweiterung bei Upstream-Updates mitführen. Nicht gemeldete Kosten werden als unbekannt gespeichert und nicht geschätzt. Die CLI-Version wird im Container festgeschrieben. Ein leerer Codex-Modellname verwendet die Vorgabe dieser CLI-Version.

## Alternatives

1. Die Factory unverändert für Claude betreiben und Codex separat aufrufen: weniger Änderungen, aber kein gemeinsamer Issue- und Abnahmeprozess.
2. Einen zweiten Runner oder ein neues Agent-Framework aufsetzen: klare Trennung, aber doppelte Betriebs- und Statuslogik.

## Payoff trigger

Sobald Upstream eine kompatible Provider-Schnittstelle anbietet, die lokale Erweiterung dagegen abgleichen und möglichst ablösen. Den Leser für alte Claude-Protokolle entfernen, wenn keine alten Jobs mehr vorhanden sind und das Upstream-Format feststeht.
