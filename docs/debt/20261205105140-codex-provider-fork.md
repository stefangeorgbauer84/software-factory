---
id: 20261205105140
title: codex-provider-fork
principal: unknown
interest: unknown
hotspot: runner/providers.ts,image/run-agent.mjs,decisions/0001-codex-provider.md
business_capability: software-factory
payoff_trigger: Upstream bietet eine kompatible Provider-Schnittstelle an
quadrant: prudent-deliberate
category: migration
ai_authored: true
created: 2026-12-05
---

Der eigene Fork erweitert den Claude-spezifischen Upstream um Codex und ein gemeinsames Ergebnisformat. Der Runner liest für bestehende Jobs weiterhin alte Claude-Protokolle. Diese Kompatibilität und die Providererweiterung müssen bei Upstream-Updates geprüft werden; die Architekturentscheidung steht in decisions/0001-codex-provider.md.
