// Regressionstests für die Sicherung des Arbeitsstands nach einem Bau-Lauf ohne Ergebnis-Meldung (Issue #8).
// Ausführen: node --test image/secure-work.test.mjs   (nur git und bash; kein GitHub, kein Docker, keine Tokens)
//
// Regeln (Antwort im Issue #8, Option 1): nur vorhandene Commits des Job-Branches pushen. Nicht committete Änderungen
// bleiben unangetastet im lokalen Job-Baum und werden nur gemeldet (git status --short, Diff-Statistik).
// Kein Commit, kein add, kein Stash, kein Reset, kein Force-Push.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeJob } from "./entrypoint-fixture.mjs";

const SECURE = join(dirname(fileURLToPath(import.meta.url)), "secure-work.sh");

function secure(job, extraEnv = {}) {
  const r = spawnSync("bash", [SECURE], { cwd: job.root, env: { ...job.env, ...extraEnv }, encoding: "utf8", timeout: 60_000 });
  const file = join(job.work, "salvage.json");
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, salvage: existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null };
}
const remoteHead = (job, branch) => {
  const r = spawnSync("git", ["--git-dir", job.origin, "rev-parse", "--verify", "-q", `refs/heads/${branch}`], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
};

/** Zustand wie in open-knowledge-os#30: Job-Branch mit ungepushten Commits und ungesicherten Änderungen. */
function almostDone(job) {
  job.clone();
  job.g("checkout", "-q", "-b", "factory/30", "origin/main");
  writeFileSync(join(job.repo, "server.ts"), "export const start = () => 1;\n");
  job.g("add", ".");
  job.g("commit", "-qm", "stdio-Transport");
  writeFileSync(join(job.repo, "server.test.ts"), "test\n");
  job.g("add", ".");
  job.g("commit", "-qm", "Smoke-Test");
  const head = job.g("rev-parse", "HEAD");
  // nicht committet: geänderte Datei und neue Datei
  writeFileSync(join(job.repo, "README.md"), "basis\nnoch nicht committet\n");
  writeFileSync(join(job.repo, "notiz.md"), "neu, nicht versioniert\n");
  return head;
}

test("AK-1: vorhandene Commits werden gepusht, nicht committete Arbeit bleibt unangetastet und wird gemeldet", () => {
  const job = makeJob();
  const head = almostDone(job);
  const before = job.g("status", "--porcelain", "--untracked-files=all");

  const r = secure(job);
  assert.equal(r.code, 0, r.stderr);
  // Branch-Push: origin hat jetzt genau den lokalen Stand
  assert.equal(remoteHead(job, "factory/30"), head);
  // Keine WIP-Commits, kein Stash, Arbeitsbaum unverändert
  assert.equal(job.g("rev-parse", "HEAD"), head);
  assert.equal(job.g("stash", "list"), "");
  assert.equal(job.g("status", "--porcelain", "--untracked-files=all"), before);
  assert.equal(readFileSync(join(job.repo, "README.md"), "utf8"), "basis\nnoch nicht committet\n");
  assert.equal(readFileSync(join(job.repo, "notiz.md"), "utf8"), "neu, nicht versioniert\n");

  const s = r.salvage;
  assert.ok(s, "salvage.json fehlt");
  assert.equal(s.pushed, true);
  assert.equal(s.branch, "factory/30");
  assert.equal(s.head, head);
  assert.equal(s.base, "main");
  assert.equal(s.commits, 2);
  // Diff-Statistik der Commits gegenüber der Basis
  assert.match(s.diffstat, /server\.ts/);
  assert.match(s.diffstat, /server\.test\.ts/);
  assert.match(s.diffstat, /2 files changed/);
  // Nicht committete Änderungen: git status --short und Diff-Statistik
  assert.match(s.status, /^ M README\.md$/m);
  assert.match(s.status, /^\?\? notiz\.md$/m);
  assert.match(s.uncommittedStat, /README\.md/);
});

test("Bereits gepushter Stand: nichts zu tun, trotzdem Bericht", () => {
  const job = makeJob();
  const head = almostDone(job);
  job.g("push", "-q", "origin", "factory/30");
  const r = secure(job);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.salvage.pushed, true);
  assert.equal(r.salvage.head, head);
  assert.equal(remoteHead(job, "factory/30"), head);
});

test("Auseinandergelaufene Stände: kein Force-Push, gepushter Stand bleibt erhalten", () => {
  const job = makeJob();
  const local = almostDone(job);
  const pushed = job.pushFrom("factory/30", "fremd.txt", "remote\n");
  const r = secure(job);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.salvage.pushed, false);
  assert.match(r.salvage.note, /nicht gepusht/i);
  assert.equal(remoteHead(job, "factory/30"), pushed, "gepushter Stand wurde überschrieben");
  assert.equal(job.g("rev-parse", "factory/30"), local);
});

test("Kein lokaler Job-Branch: nichts gepusht, kein anderer Branch angefasst", () => {
  const job = makeJob();
  job.clone();
  job.g("checkout", "-q", "-b", "anderer");
  writeFileSync(join(job.repo, "x.txt"), "x\n");
  job.g("add", "."); job.g("commit", "-qm", "x");
  const r = secure(job);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.salvage.pushed, false);
  assert.equal(remoteHead(job, "factory/30"), null);
  assert.equal(remoteHead(job, "anderer"), null);
});

test("Kein Repo im Job-Ordner: Bericht statt Absturz", () => {
  const job = makeJob();
  const r = secure(job);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.salvage.pushed, false);
  assert.match(r.salvage.note, /Repo/);
});

test("AK-2: Retry übernimmt den gesicherten Branch, auch wenn der lokale Job-Ordner verloren ist", () => {
  const job = makeJob();
  const head = almostDone(job);
  assert.equal(secure(job).salvage.pushed, true);
  // Job-Ordner weg (z. B. Server neu aufgesetzt): der nächste Lauf klont neu
  rmSync(job.repo, { recursive: true, force: true });
  const r = job.run({ FACTORY_RUN_ID: "run-retry" });
  assert.equal(r.code, 0, r.stderr + r.errLog);
  assert.equal(r.reached.branch, "factory/30");
  assert.equal(r.reached.head, head);
});

test("AK-2: Retry mit erhaltenem Job-Ordner arbeitet auf dem gesicherten Stand inkl. ungesicherter Änderungen weiter", () => {
  const job = makeJob();
  const head = almostDone(job);
  secure(job);
  const r = job.run({ FACTORY_RUN_ID: "run-retry" });
  assert.equal(r.code, 0, r.stderr + r.errLog);
  assert.equal(r.reached.head, head);
  assert.equal(readFileSync(join(job.repo, "README.md"), "utf8"), "basis\nnoch nicht committet\n");
  assert.equal(readFileSync(join(job.repo, "notiz.md"), "utf8"), "neu, nicht versioniert\n");
});
