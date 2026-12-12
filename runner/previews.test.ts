// Regressionstests für die Vergabe der Vorschau-Plätze (Issue #9).
// Docker und GitHub werden simuliert: Container, PRs und Kommentare liegen nur im Speicher.
// Ausführen: node --test runner/previews.test.ts

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = () => mkdtempSync(join(tmpdir(), "sf-preview-test-"));
process.env.FACTORY_CADDYFILE = join(tmp(), "Caddyfile");

// ---------- Simulierte Welt ----------

type FakeContainer = { labels: Record<string, string>; running: boolean };
const world = {
  containers: new Map<string, FakeContainer>(),
  /** offene PRs pro Repo und Issue-Nummer */
  prs: new Map<string, { number: number; url: string; sha: string }>(),
  issueComments: [] as { repo: string; issue: number; body: string }[],
  prComments: [] as { number: number; body: string }[],
  failRm: new Set<string>(),
};
const logs: any[] = [];

function respond(cmd: string[], stdin: string): { out: string; code: number } {
  const [tool, a, b] = cmd;
  const arg = (name: string) => cmd[cmd.indexOf(name) + 1];
  if (tool === "docker") {
    if (a === "ps" && cmd.includes("label=sf.preview=1")) return { out: [...world.containers.keys()].join("\n") + "\n", code: 0 };
    if (a === "ps") return { out: "sf-caddy\n", code: 0 };
    if (a === "inspect") {
      const c = world.containers.get(b);
      if (!c) return { out: "", code: 1 };
      return { out: JSON.stringify([{ Config: { Labels: c.labels }, State: { Running: c.running } }]), code: 0 };
    }
    if (a === "rm") {
      const name = cmd[cmd.length - 1];
      if (world.failRm.has(name)) return { out: "", code: 1 };
      world.containers.delete(name);
      return { out: "", code: 0 };
    }
    if (a === "run" && cmd.includes("-d") && cmd.includes("sf.preview=1")) {
      const labels: Record<string, string> = {};
      cmd.forEach((x, i) => { if (cmd[i - 1] === "--label") { const [k, v] = x.split("="); labels[k] = v; } });
      world.containers.set(arg("--name"), { labels, running: true });
      return { out: "id\n", code: 0 };
    }
    if (a === "run") return { out: "HASH\n", code: 0 }; // Quellcode holen, Passwort-Hash
    return { out: "", code: 0 }; // exec (Caddy neu laden) u. a.
  }
  if (tool === "gh") {
    if (a === "auth" && b === "token") return { out: "ghp_test\n", code: 0 };
    if (a === "api" && String(b).includes("/contents/.factory/Dockerfile")) return { out: "", code: 1 };
    if (a === "pr" && b === "list") {
      const repo = arg("-R"), issue = Number(arg("--head").replace("factory/", ""));
      const pr = world.prs.get(`${repo}#${issue}`);
      return { out: JSON.stringify(pr ? [{ number: pr.number, url: pr.url, headRefOid: pr.sha }] : []), code: 0 };
    }
    if (a === "pr" && b === "view") return { out: JSON.stringify({ comments: [] }), code: 0 };
    if (a === "pr" && b === "comment") { world.prComments.push({ number: Number(cmd[3]), body: stdin }); return { out: "", code: 0 }; }
    if (a === "issue" && b === "comment") {
      world.issueComments.push({ repo: arg("-R"), issue: Number(cmd[3]), body: stdin });
      return { out: "", code: 0 };
    }
  }
  return { out: "", code: 0 };
}

(globalThis as any).Bun = {
  spawn(cmd: string[], opts: any) {
    let result = { out: "", code: 0 };
    const exited = (async () => {
      const stdin = opts.stdin instanceof Blob ? await opts.stdin.text() : "";
      result = respond(cmd, stdin);
      return result.code;
    })();
    const stream = (pick: () => string) => new ReadableStream({ async start(c) { await exited; c.enqueue(new TextEncoder().encode(pick())); c.close(); } });
    return { stdout: stream(() => result.out), stderr: stream(() => ""), exited, kill() {} };
  },
};
const origLog = console.log;
console.log = (line: string) => { try { logs.push(JSON.parse(line)); } catch { origLog(line); } };

const main = await import("./main.ts");
const { syncPreviews, setContainerUid, setFactoryLogin, lastFactoryMarker, humanCommentsSinceFactory } = main;
type Config = import("./main.ts").Config;
setContainerUid(process.getuid!(), process.getgid!());
setFactoryLogin("factory-bot");

const REPO = "acme/app";
const cfg = (max = 1, extra: Partial<Config> = {}): Config => ({
  repos: [REPO], label: "factory", maxParallel: 1, model: "opus", workflow: "starter-kit", pollSeconds: 60,
  jobTimeoutMinutes: 90, image: "job", dataDir: tmp(), containerMemory: "3g", maxReworks: 2,
  preview: { host: "1.2.3.4", password: "pw", max }, ...extra,
});
const reviewIssue = (n: number, comments: any[] = []) =>
  ({ number: n, title: `T${n}`, body: "", url: `u${n}`, labels: [{ name: "factory" }, { name: "factory:review" }], comments });
const openPr = (n: number, sha = `sha${n}`) => world.prs.set(`${REPO}#${n}`, { number: 100 + n, url: `https://x/pull/${100 + n}`, sha });
const runningPreview = (n: number, slot: number, opts: { running?: boolean; sha?: string; repo?: string } = {}) =>
  world.containers.set(`sf-preview-${(opts.repo ?? REPO).replace("/", "-")}-${n}`, {
    labels: { "sf.preview": "1", "sf.repo": opts.repo ?? REPO, "sf.issue": String(n), "sf.sha": opts.sha ?? `sha${n}`, "sf.slot": String(slot) },
    running: opts.running ?? true,
  });
const previewOf = (n: number, repo = REPO) =>
  [...world.containers.values()].find((c) => c.labels["sf.repo"] === repo && c.labels["sf.issue"] === String(n));
const noticesFor = (n: number) => world.issueComments.filter((c) => c.issue === n && c.body.includes("notice:preview-slot"));
const events = (name: string, issue?: number) => logs.filter((l) => l.event === name && (issue === undefined || l.issue === issue));

beforeEach(() => {
  world.containers.clear(); world.prs.clear(); world.failRm.clear();
  world.issueComments.length = 0; world.prComments.length = 0; logs.length = 0;
  main.resetPreviewState();
});

// ---------- AK-1: abgestürzte oder gestoppte Vorschau ----------

test("AK-1: abgestürzte Vorschau gibt ihren Platz sofort frei, ein wartender PR bekommt ihn im selben Durchlauf", async () => {
  runningPreview(1, 1, { running: false });
  openPr(1); openPr(2);
  await syncPreviews(cfg(1), REPO, [reviewIssue(1), reviewIssue(2)] as any);
  assert.equal(events("preview:stopped", 1)[0]?.reason, "abgestürzt");
  // Der abgestürzte Stand startet nicht sofort wieder auf demselben Platz, der wartende PR geht vor
  assert.equal(previewOf(2)?.labels["sf.slot"], "1");
  assert.equal(previewOf(1), undefined);
});

test("AK-1: abgestürzte Vorschau ohne Konkurrenz startet auf dem freien Platz neu", async () => {
  runningPreview(1, 1, { running: false });
  openPr(1);
  await syncPreviews(cfg(1), REPO, [reviewIssue(1)] as any);
  assert.equal(previewOf(1)?.running, true);
  assert.equal(previewOf(1)?.labels["sf.slot"], "1");
});

test("Lässt sich eine abgestürzte Vorschau nicht entfernen, wird ihr Platz nicht doppelt vergeben", async () => {
  runningPreview(1, 1, { running: false });
  world.failRm.add("sf-preview-acme-app-1");
  openPr(1); openPr(2);
  await syncPreviews(cfg(1), REPO, [reviewIssue(1), reviewIssue(2)] as any);
  assert.equal(previewOf(2), undefined);
  assert.equal(events("preview:error", 1).length, 1);
  // Im nächsten Durchlauf klappt das Entfernen, dann ist der Platz frei
  world.failRm.clear();
  await syncPreviews(cfg(1), REPO, [reviewIssue(1), reviewIssue(2)] as any);
  assert.equal(previewOf(2)?.labels["sf.slot"], "1");
});

// ---------- AK-2: geschlossener oder gemergter PR ----------

test("AK-2: Platz eines geschlossenen PRs wird im nächsten Durchlauf frei und neu vergeben", async () => {
  runningPreview(1, 1);
  openPr(1); openPr(2);
  const issues = [reviewIssue(1), reviewIssue(2)] as any;
  await syncPreviews(cfg(1), REPO, issues);
  assert.equal(previewOf(2), undefined, "Pool voll: #2 wartet");

  world.prs.delete(`${REPO}#1`); // PR geschlossen, Issue steht noch auf Review
  await syncPreviews(cfg(1), REPO, issues);
  assert.equal(previewOf(1), undefined);
  assert.equal(events("preview:stopped", 1)[0]?.reason, "kein offener PR");
  assert.equal(previewOf(2)?.labels["sf.slot"], "1");
});

test("AK-2: Platz eines gemergten PRs (Issue geschlossen) wird im nächsten Durchlauf frei", async () => {
  runningPreview(1, 1);
  openPr(2);
  await syncPreviews(cfg(1), REPO, [reviewIssue(2)] as any); // #1 nicht mehr unter den offenen Issues
  assert.equal(previewOf(1), undefined);
  assert.equal(previewOf(2)?.labels["sf.slot"], "1");
});

test("Vorschau eines Repos, das nicht mehr konfiguriert ist, gibt ihren Platz frei", async () => {
  runningPreview(5, 1, { repo: "acme/alt" });
  openPr(2);
  await main.removeOrphanPreviews(cfg(1));
  await syncPreviews(cfg(1), REPO, [reviewIssue(2)] as any);
  assert.equal(previewOf(5, "acme/alt"), undefined);
  assert.equal(previewOf(2)?.labels["sf.slot"], "1");
});

// ---------- AK-3: voller Pool ----------

test("AK-3: bei vollem Pool genau ein Hinweis pro Issue, auch über mehrere Durchläufe", async () => {
  runningPreview(1, 1);
  openPr(1); openPr(2); openPr(3);
  const issues = [reviewIssue(1), reviewIssue(2), reviewIssue(3)] as any;
  for (let i = 0; i < 3; i++) await syncPreviews(cfg(1), REPO, issues);
  assert.equal(noticesFor(1).length, 0);
  assert.equal(noticesFor(2).length, 1);
  assert.equal(noticesFor(3).length, 1);
  assert.ok(noticesFor(2)[0].body.includes("1/1"), noticesFor(2)[0].body);
  // preview:no-slot nur bei Änderung, nicht in jedem Durchlauf
  assert.equal(events("preview:no-slot", 2).length, 1);
  assert.equal(events("preview:no-slot", 3).length, 1);
});

test("AK-3: vorhandener Hinweis im Issue (z. B. nach Runner-Neustart) wird nicht wiederholt", async () => {
  runningPreview(1, 1);
  openPr(1); openPr(4);
  const old = { author: { login: "factory-bot" }, body: "<!-- software-factory:notice:preview-slot -->\nalt", createdAt: "2026-12-12T10:00:00Z" };
  await syncPreviews(cfg(1), REPO, [reviewIssue(1), reviewIssue(4, [old])] as any);
  assert.equal(noticesFor(4).length, 0);
});

test("Hinweis-Kommentar steuert nichts: Antworten und letzter Marker bleiben gültig", () => {
  const c = (login: string, body: string) => ({ author: { login }, body, createdAt: "2026-12-12T10:00:00Z" });
  const issue = reviewIssue(2, [
    c("factory-bot", "<!-- software-factory:review:accept -->\nBereit"),
    c("factory-bot", "Bitte den Button blau machen"),
    c("factory-bot", "<!-- software-factory:notice:preview-slot -->\nAlle Plätze belegt"),
  ]);
  assert.deepEqual(lastFactoryMarker(issue as any), { status: "review", phase: "accept" });
  assert.equal(humanCommentsSinceFactory(cfg(), issue as any).length, 1);
});

// ---------- factory-status ----------

test("factory-status zeigt Belegung (belegt/gesamt), belegende und wartende Issues", () => {
  const text = main.formatPreviewStatus({
    max: 2,
    previews: [
      { name: "a", repo: REPO, issue: 4, sha: "s", slot: 1, running: true },
      { name: "b", repo: "acme/web", issue: 7, sha: "s", slot: 2, running: false },
    ],
    waiting: { [REPO]: [5, 6] },
  });
  assert.match(text, /2\/2 belegt/);
  assert.match(text, /Platz 1: acme\/app #4/);
  assert.match(text, /Platz 2: acme\/web #7 \(abgestürzt/);
  assert.match(text, /acme\/app #5, #6/);
  assert.match(main.formatPreviewStatus({ max: 1, previews: [], waiting: {} }), /0\/1 belegt/);
});
