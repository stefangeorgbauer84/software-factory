// Regressionstests für die Branchwahl im Entrypoint (Issue #4): Ein Wiederanlauf darf lokale Arbeit nicht verlieren.
// Ausführen: node --test image/entrypoint.test.mjs   (nur git und bash; kein GitHub, kein Docker, keine Tokens)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeJob } from "./entrypoint-fixture.mjs";

/** Zustand wie bei open-knowledge-os#30: lokaler Job-Branch mit ungepushtem Commit, Datei nur dort und zusätzlich geändert. */
function localJobBranchWithWork(job) {
  job.clone();
  job.g("checkout", "-q", "-b", "factory/30", "origin/main");
  writeFileSync(join(job.repo, "nur-lokal.ts"), "commit-stand\n");
  writeFileSync(join(job.repo, "README.md"), "basis\ngeändert im Commit\n");
  job.g("add", ".");
  job.g("commit", "-qm", "ungepushter Zwischenstand");
  const commit = job.g("rev-parse", "HEAD");
  writeFileSync(join(job.repo, "nur-lokal.ts"), "commit-stand\nplus ungesicherte Änderung\n");
  writeFileSync(join(job.repo, "neu-untracked.ts"), "neue Datei\n");
  return commit;
}

test("1. Wiederanlauf übernimmt lokalen Job-Branch mit ungepushtem Commit und schmutzigem Baum", () => {
  const job = makeJob();
  const commit = localJobBranchWithWork(job);
  job.pushFrom("main", "neu-auf-main.txt", "x\n"); // main ist inzwischen weiter
  const r = job.run();
  assert.equal(r.code, 0, r.stderr + r.errLog);
  assert.ok(r.reached, "Dummy-Agent wurde nicht erreicht");
  assert.equal(r.reached.branch, "factory/30");
  assert.equal(r.reached.head, commit);
  assert.equal(readFileSync(join(job.repo, "nur-lokal.ts"), "utf8"), "commit-stand\nplus ungesicherte Änderung\n");
  assert.equal(readFileSync(join(job.repo, "neu-untracked.ts"), "utf8"), "neue Datei\n");
  assert.equal(job.g("stash", "list"), "");
  assert.equal(job.g("rev-list", "--count", "HEAD"), "2", "keine zusätzlichen WIP-Commits");
});

test("1b. Sauberer lokaler Job-Branch mit ungepushtem Commit wird nicht auf main zurückgesetzt", () => {
  const job = makeJob();
  const commit = localJobBranchWithWork(job);
  job.g("add", ".");
  job.g("commit", "-qm", "zweiter Stand");
  const head = job.g("rev-parse", "HEAD");
  job.g("checkout", "-q", "main"); // ein anderer Branch ist ausgecheckt, Baum sauber
  const r = job.run();
  assert.equal(r.code, 0, r.stderr + r.errLog);
  assert.equal(r.reached.branch, "factory/30");
  assert.equal(r.reached.head, head);
  assert.ok(job.g("rev-list", "HEAD").includes(commit));
});

test("1c. Lokaler Job-Branch, der hinter dem gepushten Stand liegt, wird vorgespult", () => {
  const job = makeJob();
  job.clone();
  job.g("checkout", "-q", "-b", "factory/30", "origin/main");
  const pushed = job.pushFrom("factory/30", "gepusht.txt", "remote\n");
  const r = job.run();
  assert.equal(r.code, 0, r.stderr + r.errLog);
  assert.equal(r.reached.head, pushed);
});

test("2. Neuer Job ohne lokalen oder Remote-Branch startet sauber von der Basis", () => {
  const job = makeJob();
  const main = job.pushFrom("main", "neu.txt", "y\n");
  const r = job.run(); // klont frisch
  assert.equal(r.code, 0, r.stderr + r.errLog);
  assert.equal(r.reached.branch, "factory/30");
  assert.equal(r.reached.head, main);
  assert.equal(job.g("status", "--porcelain"), "");
});

test("2b. Vorhandener Remote-Branch ohne lokalen Branch wird übernommen", () => {
  const job = makeJob();
  job.clone();
  const pushed = job.pushFrom("factory/30", "gepusht.txt", "remote\n");
  const r = job.run();
  assert.equal(r.code, 0, r.stderr + r.errLog);
  assert.equal(r.reached.head, pushed);
});

test("3. Schmutziger Baum auf fremdem Branch wird ohne Datenverlust und mit klarer Meldung abgewiesen", () => {
  const job = makeJob();
  job.clone();
  job.g("checkout", "-q", "-b", "fremd");
  writeFileSync(join(job.repo, "README.md"), "fremde Arbeit\n");
  writeFileSync(join(job.repo, "fremd-neu.txt"), "untracked\n");
  const r = job.run();
  assert.notEqual(r.code, 0);
  assert.equal(r.reached, null, "Agent darf nicht starten");
  assert.equal(job.g("rev-parse", "--abbrev-ref", "HEAD"), "fremd");
  assert.equal(readFileSync(join(job.repo, "README.md"), "utf8"), "fremde Arbeit\n");
  assert.equal(readFileSync(join(job.repo, "fremd-neu.txt"), "utf8"), "untracked\n");
  assert.equal(job.g("stash", "list"), "");
  assert.match(r.errLog, /Branch "fremd", erwartet war "factory\/30"/);
  assert.match(r.errLog, /factory\/30/);
  assert.equal(r.state?.stage, "checkout");
  assert.equal(r.state?.run, "run-neu");
  assert.equal(r.state?.exitCode, r.code);
});

test("3b. Schmutziger Baum ohne Branch (detached HEAD) wird abgewiesen", () => {
  const job = makeJob();
  job.clone();
  job.g("checkout", "-q", "--detach");
  writeFileSync(join(job.repo, "README.md"), "unklar\n");
  const r = job.run();
  assert.notEqual(r.code, 0);
  assert.equal(r.reached, null);
  assert.equal(readFileSync(join(job.repo, "README.md"), "utf8"), "unklar\n");
  assert.match(r.errLog, /kein Branch|detached/i);
});

test("3c. Lokaler und gepushter Job-Branch sind auseinandergelaufen: Stopp ohne Reset", () => {
  const job = makeJob();
  job.clone();
  job.g("checkout", "-q", "-b", "factory/30", "origin/main");
  writeFileSync(join(job.repo, "lokal.txt"), "lokal\n");
  job.g("add", ".");
  job.g("commit", "-qm", "lokal");
  const local = job.g("rev-parse", "HEAD");
  job.pushFrom("factory/30", "remote.txt", "remote\n");
  const r = job.run();
  assert.notEqual(r.code, 0);
  assert.equal(r.reached, null);
  assert.equal(job.g("rev-parse", "factory/30"), local);
  assert.match(r.errLog, /auseinander/);
});

test("Abnahme startet weiterhin mit genau dem gepushten Stand", () => {
  const job = makeJob();
  job.clone();
  const pushed = job.pushFrom("factory/30", "gepusht.txt", "remote\n");
  job.g("fetch", "-q", "origin");
  job.g("checkout", "-q", "-b", "factory/30", "origin/factory/30");
  writeFileSync(join(job.repo, "rest.txt"), "Rest eines Laufs\n");
  const r = job.run({ PHASE: "accept" });
  assert.equal(r.code, 0, r.stderr + r.errLog);
  assert.equal(r.reached.head, pushed);
  assert.equal(job.g("status", "--porcelain"), "");
});

test("Entrypoint hält den erreichten Schritt des aktuellen Laufs fest", () => {
  const job = makeJob();
  const r = job.run();
  assert.equal(r.code, 0, r.stderr + r.errLog);
  assert.deepEqual(r.state, { run: "run-neu", stage: "agent", exitCode: 0 });
  assert.equal(r.reached.run, "run-neu");
});
