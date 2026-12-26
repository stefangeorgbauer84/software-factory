// Tests für factory-stats gegen ein Beispiel-Eventlog (Issue #8).
// Ausführen: node --test scripts/factory-stats.test.ts   (Node 22.6+; kein GitHub, kein Docker)
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const STATS = join(import.meta.dirname, "factory-stats.ts");

const run = (over: Record<string, unknown>) => ({
  t: "2026-12-11T22:34:00.000Z", repo: "a/open-knowledge-os", issue: 30, phase: "build", mode: "new",
  status: "failed", exitCode: 0, seconds: 600, turns: 40, costUsd: 1, model: "opus", provider: "claude", ...over,
});

/** Beispiel-Eventlog: 3× ohne Ergebnis, je 1× Zeitlimit, Checks, Agent-Fehler, Abbruch vor Start, 2× alt ohne Grund. */
const EXAMPLE = [
  run({ reason: "no-result" }),
  run({ reason: "no-result", mode: "report" }),
  run({ reason: "no-result", phase: "check" }),
  run({ reason: "timeout", exitCode: 137 }),
  run({ reason: "checks" }),
  run({ reason: "agent-error", exitCode: 1 }),
  run({ reason: "pre-agent", exitCode: 3 }),
  run({}),                                   // ältere Einträge ohne Grund
  run({ phase: "accept" }),
  run({ status: "accepting" }),
  run({ status: "approved", phase: "check" }),
  run({ status: "review", phase: "accept" }),
];

function stats(lines: unknown[], ...args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "sf-stats-"));
  const file = join(dir, "metrics.jsonl");
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const r = spawnSync(process.execPath, [STATS, ...args], { env: { ...process.env, FACTORY_METRICS: file }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

test("AK-3: factory-stats weist 'ohne Ergebnis' in einer eigenen Zeile aus", () => {
  const out = stats(EXAMPLE);
  assert.match(out, /^Fehlgeschlagen\s+9$/m);
  assert.match(out, /^\s+ohne Ergebnis\s+3$/m);
  assert.match(out, /^\s+Zeitlimit\s+1$/m);
  assert.match(out, /^\s+Checks nicht grün\s+1$/m);
  assert.match(out, /^\s+Agent-Fehler\s+1$/m);
  assert.match(out, /^\s+Abbruch vor Agentstart\s+1$/m);
  assert.match(out, /^\s+ohne erfassten Grund\s+2$/m);
  assert.match(out, /Ergebnis nachgefordert\s+1/);
});

test("factory-stats --json enthält die Aufschlüsselung der Fehlschläge", () => {
  const s = JSON.parse(stats(EXAMPLE, "--json"));
  assert.equal(s.fehlgeschlagen, 9);
  assert.deepEqual(s.fehlgruende, {
    ohneErgebnis: 3, zeitlimit: 1, checks: 1, agentFehler: 1, vorAgentstart: 1, ohneGrund: 2,
  });
});

test("Altes Eventlog ohne Gründe: alles bleibt unter 'fehlgeschlagen', 'ohne Ergebnis' ist 0", () => {
  const out = stats([run({}), run({}), run({ status: "approved", phase: "check" })]);
  assert.match(out, /^Fehlgeschlagen\s+2$/m);
  assert.match(out, /^\s+ohne Ergebnis\s+0$/m);
  assert.match(out, /^\s+ohne erfassten Grund\s+2$/m);
});
