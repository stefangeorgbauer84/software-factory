// Software Factory – Runner
// Läuft dauerhaft auf dem Server. Holt GitHub Issues mit dem Label "factory",
// startet pro Issue einen Docker-Container mit Claude Code und hält Labels und Board aktuell.
// Er schreibt selbst nie Code. Das macht der Agent im Container.

import {
  appendFileSync, closeSync, constants, existsSync, fchownSync, fstatSync, mkdirSync, openSync, readFileSync, readSync,
  rmSync, statSync, writeFileSync, writeSync, chownSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import {
  agentAuthArgs, availableProviders, effortFor, effortWarnings, explicitProviderFor, modelFor,
  nextAvailableProvider, providerOf, providerOrderOf, quotaErrorReason, type Effort, type Phase, type PhaseModelOverride, type Provider,
} from "./providers.ts";
import { redact as redactAgentText } from "../image/agent-utils.mjs";

export type Config = {
  repos: string[];
  label: string;
  /** Wie viele Agent-Läufe gleichzeitig, über alle Phasen und Repos (Prüfung, Bau, Abnahme, Verbesserung) */
  maxParallel: number;
  /** Standard-Anbieter. Pro Issue überschreibbar mit Label `agent:claude`, `agent:codex` oder `agent:gemini`. */
  provider?: Provider;
  /** Automatische Fallback-Reihenfolge der Anbieter (z. B. `["gemini", "claude", "codex"]`). Erstes Element ist der Standard. */
  providerOrder?: Provider[];
  /** Modell je Anbieter; `model` gilt nur für den Standard-Anbieter. Leer = Vorgabe der CLI. */
  models?: Partial<Record<Provider, string>>;
  /** Optionales Modell-Override je Phase (`check`, `build`, `accept`), als String oder je Anbieter. */
  phaseModels?: Partial<Record<Phase, PhaseModelOverride>>;
  /** Optionales Effort-Level je Phase (`low`, `medium`, `high`, `xhigh`, `max`). */
  phaseEfforts?: Partial<Record<Phase, Effort>>;
  /** Effort je Anbieter (`low`, `medium`, `high`, `xhigh`, `max`). Nur Claude unterstützt ihn. Leer = Vorgabe der CLI. */
  efforts?: Partial<Record<Provider, string>>;
  codexAuthDir?: string;
  geminiAuthDir?: string;
  model: string;
  workflow: string;
  pollSeconds: number;
  jobTimeoutMinutes: number;
  image: string;
  dataDir: string;
  containerMemory: string;
  /** Wie oft die Abnahme zurück in die Entwicklung geben darf. Danach entscheidet der Mensch. */
  maxReworks: number;
  /** GitHub-Nutzer, deren Kommentare die Factory als Antwort oder Änderungswunsch annimmt (zusätzlich zum eigenen Login) */
  allowedUsers?: string[];
  project?: { owner: string; number: number };
  /** Factory-Repo, in dem der Verbesserungs-Lauf Vorschläge als Pull Request öffnet */
  factoryRepo?: string;
  /** Verbesserungs-Lauf automatisch alle X Tage (zusätzlich zu `factory-improve`). Standard: aus */
  improve?: { everyDays?: number };
  /** Optionaler lokaler Lesespiegel des Obsidian-Vaults (wird als /wissen:ro in Job-Container eingehängt) */
  wissenDir?: string;
  /** Vorschau pro PR mit Passwortschutz (Nutzer "factory"). Mit domain über HTTPS, sonst http://<host>:<4000+slot> */
  preview?: { host: string; domain?: string; password: string; max?: number; memory?: string };
};

type Comment = { author: { login: string } | null; body: string; createdAt: string };
type Issue = { number: number; title: string; body: string; url: string; labels: { name: string }[]; comments: Comment[] };
type Container = { name: string; repo: string; issue: number; phase: Phase; mode: string; running: boolean; startedAt: string; finishedAt: string; exitCode: number; provider?: Provider; model?: string; runId?: string };
/** report = erneuter Bau nach einem Lauf ohne Ergebnis-Meldung: zuerst nur das Ergebnis nachfordern (Issue #8) */
type Mode = "new" | "answer" | "change-request" | "retry" | "rework" | "report";
const MODES: Mode[] = ["new", "answer", "change-request", "retry", "rework", "report"];

const CONFIG_PATH = process.env.FACTORY_CONFIG ?? "/etc/software-factory/config.json";
const MARK = "<!-- software-factory:";
// Status eines Issues (Label factory:<status>) und die Spalte dazu auf dem Board
const STATUS: Record<string, { name: string; color: string; description: string }> = {
  new: { name: "Neu", color: "GRAY", description: "Angelegt, die Factory hat es noch nicht geprüft" },
  checking: { name: "In Prüfung", color: "BLUE", description: "Die Factory prüft Spec bzw. Bug-Beschreibung" },
  question: { name: "Rückfrage", color: "YELLOW", description: "Die Factory braucht eine Antwort von dir" },
  rejected: { name: "Abgelehnt", color: "RED", description: "So nicht baubar, die Spec muss überarbeitet werden" },
  approved: { name: "Freigegeben", color: "PURPLE", description: "Prüfung bestanden, wartet auf einen freien Platz" },
  working: { name: "In Arbeit", color: "ORANGE", description: "Architektur, Umsetzung, Tests" },
  accepting: { name: "Abnahme", color: "BLUE", description: "Ein unabhängiger Agent testet den Pull Request" },
  review: { name: "Review", color: "PINK", description: "PR und Vorschau sind bereit, du bist dran" },
  done: { name: "Fertig", color: "GREEN", description: "Gemergt" },
  failed: { name: "Fehlgeschlagen", color: "RED", description: "Technisch hängen geblieben, Kommentar startet neuen Versuch" },
};
const STEPS: Record<string, string> = { architecture: "Architektur", implementing: "Umsetzung", verifying: "Tests" };
// Alte Labels (vor dem neuen Status-Modell) → neue
const LEGACY: Record<string, string> = {
  queued: "new", triage: "checking", investigating: "working", implementing: "working",
  verifying: "working", pr: "review", waiting: "question",
};
let CONTAINER_UID = 1001; // Nutzer im Job-Image, wird beim Start aus dem Image gelesen
let CONTAINER_GID = 1001;
export const setContainerUid = (uid: number, gid = uid) => { CONTAINER_UID = uid; CONTAINER_GID = gid; };
/** GitHub-Login, unter dem die Factory kommentiert. Nur Marker dieses Logins zählen als Factory-Zustand. */
let FACTORY_LOGIN = "";
export const setFactoryLogin = (login: string) => { FACTORY_LOGIN = login; };

function log(event: string, data: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ t: new Date().toISOString(), event, ...data }));
}

/** Bereits geloggte Konfig-Hinweise: die Konfig wird bei jedem Poll neu gelesen, jeder Hinweis erscheint nur einmal. */
const loggedConfigWarnings = new Set<string>();

export function loadConfig(path = CONFIG_PATH): Config {
  const c = JSON.parse(readFileSync(path, "utf8"));
  providerOrderOf(c);
  for (const warning of effortWarnings(c)) {
    if (loggedConfigWarnings.has(warning)) continue;
    loggedConfigWarnings.add(warning);
    log("config:warning", { warning });
  }
  return {
    label: "factory", maxParallel: 2, model: modelFor({ ...c, model: undefined }, providerOf(c)), workflow: "starter-kit", pollSeconds: 60,
    jobTimeoutMinutes: 90, image: "software-factory-job:latest", dataDir: "/var/lib/software-factory",
    containerMemory: "3g", maxReworks: 2, ...c,
  };
}

async function run(cmd: string[], opts: { input?: string; env?: Record<string, string>; timeoutMs?: number } = {}): Promise<string> {
  const proc = Bun.spawn(cmd, {
    stdin: opts.input !== undefined ? new Blob([opts.input]) : "ignore",
    stdout: "pipe", stderr: "pipe",
    env: { ...process.env, ...opts.env },
  });
  // Kein Aufruf darf den Runner dauerhaft blockieren
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; proc.kill(); }, opts.timeoutMs ?? 5 * 60_000);
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]).finally(() => clearTimeout(timer));
  if (timedOut) throw new Error(`${cmd.slice(0, 3).join(" ")}: Zeitlimit überschritten`);
  if (code !== 0) throw new Error(`${cmd.slice(0, 3).join(" ")}: ${err.trim() || out.trim()}`);
  return out;
}
const gh = (args: string[], input?: string) => run(["gh", ...args], { input });
const docker = (args: string[], env?: Record<string, string>, timeoutMs?: number) => run(["docker", ...args], { env, timeoutMs });

// ---------- Dateien aus Job-Ordnern ----------
// Der Container kann in seinem Job-Ordner beliebige Dateien anlegen, auch Symlinks auf Dateien des Servers.
// Der Runner läuft als root: Er liest und schreibt dort deshalb nur normale Dateien und folgt keinen Links.

/** Liest eine normale Datei (keine Symlinks, keine Geräte oder Pipes). Bei großen Dateien das Ende. */
export function readJobFile(path: string, maxBytes = 1_000_000): string | null {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return null; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const len = Math.min(st.size, maxBytes);
    const start = st.size - len;
    const buf = Buffer.alloc(len);
    let off = 0;
    while (off < len) {
      const n = readSync(fd, buf, off, len - off, start + off);
      if (n <= 0) break;
      off += n;
    }
    return buf.subarray(0, off).toString("utf8");
  } finally { closeSync(fd); }
}

/** Legt eine Datei neu an (ein vorhandener Link wird entfernt, nicht verfolgt) und übergibt sie dem Container-Nutzer. */
export function writeJobFile(path: string, content: string, uid = CONTAINER_UID, gid = CONTAINER_GID) {
  rmSync(path, { force: true });
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
  try { writeSync(fd, content); fchownSync(fd, uid, gid); } finally { closeSync(fd); }
}

const readJobJson = (path: string, maxBytes = 200_000): any => {
  try { return JSON.parse(readJobFile(path, maxBytes) ?? ""); } catch { return null; }
};

/** Entfernt Zugangsdaten aus Texten, bevor sie öffentlich in GitHub landen. */
export function redact(text: string): string {
  return redactAgentText(text);
}

// ---------- Dauerhafter Zustand pro Issue (nur für den Runner) ----------

/** Gesicherter Arbeitsstand nach einem Bau-Lauf ohne Ergebnis-Meldung (nur geprüfte Werte aus salvage.json). */
type Salvage = { pushed: boolean; head: string | null; base: string | null; commits: number | null; at: string };
type IssueState = { lostRetries?: number; fallback?: { phase: Phase; tried: Provider[] }; salvage?: Salvage };
const stateFile = (cfg: Config, repo: string, n: number) => join(cfg.dataDir, "state", `${repo.replace("/", "__")}__${n}.json`);
function getState(cfg: Config, repo: string, n: number): IssueState {
  try { return JSON.parse(readFileSync(stateFile(cfg, repo, n), "utf8")); } catch { return {}; }
}
function setState(cfg: Config, repo: string, n: number, s: IssueState) {
  mkdirSync(join(cfg.dataDir, "state"), { recursive: true });
  writeFileSync(stateFile(cfg, repo, n), JSON.stringify(s));
}

// ---------- GitHub ----------

const stageOf = (issue: { labels: { name: string }[] }) =>
  issue.labels.map((l) => l.name).find((n) => n.startsWith("factory:"))?.slice("factory:".length);

async function setStage(repo: string, issue: Issue, stage: string) {
  const args = ["issue", "edit", String(issue.number), "-R", repo, "--add-label", `factory:${stage}`];
  for (const l of issue.labels) if (l.name.startsWith("factory:") && l.name !== `factory:${stage}`) args.push("--remove-label", l.name);
  await gh(args);
  issue.labels = issue.labels.filter((l) => !l.name.startsWith("factory:")).concat({ name: `factory:${stage}` });
}

async function comment(repo: string, n: number, stage: string, text: string) {
  await gh(["issue", "comment", String(n), "-R", repo, "--body-file", "-"], `${MARK}${stage} -->\n${text}`);
}

const loginOf = (c: Comment) => c.author?.login ?? "";
/** Kommentar der Factory selbst: Marker zählen nur, wenn sie vom Login der Factory stammen. */
export const isFactoryComment = (c: Comment) => !!FACTORY_LOGIN && loginOf(c) === FACTORY_LOGIN && c.body.includes(MARK);
/** Reiner Hinweis der Factory (z. B. "Vorschau wartet"): steuert nichts, ändert weder Status noch Antwort-Erkennung. */
export const isNoticeComment = (c: Comment, kind?: string) =>
  isFactoryComment(c) && c.body.trimStart().startsWith(`${MARK}notice:${kind ?? ""}`);
/** Darf diese Person der Factory antworten oder Änderungen wünschen? */
export const isTrusted = (cfg: Config, login: string) =>
  !!login && (login === FACTORY_LOGIN || (cfg.allowedUsers ?? []).some((u) => u.toLowerCase() === login.toLowerCase()));

/**
 * Steuermarker eines Kommentars. Die Factory schreibt ihn immer als erste Zeile; nur dort zählt er.
 * Marker weiter unten (z. B. aus zitierter Fehlerausgabe oder einem Abnahmebericht) steuern nichts.
 */
export function leadingMarker(body: string): string | null {
  return body.match(/^\s*<!-- software-factory:([\w:]+) -->/)?.[1] ?? null;
}

/** Fremdtext (Fehlerausgaben, Agent-Ergebnis) für Kommentare: HTML-Kommentaröffner entschärfen, damit nichts als Marker gilt. */
export function neutralizeMarkers(text: string): string {
  return text.replace(/<!--/g, "<! --");
}

/** Letzter Kommentar der Factory: Status und Phase aus dem Marker. */
export function lastFactoryMarker(issue: Issue): { status: string; phase?: Phase } | null {
  for (let i = issue.comments.length - 1; i >= 0; i--) {
    if (!isFactoryComment(issue.comments[i]) || isNoticeComment(issue.comments[i])) continue;
    const m = leadingMarker(issue.comments[i].body)?.match(/^(\w+)(?::(\w+))?$/);
    if (m) return { status: m[1], phase: m[2] as Phase | undefined };
  }
  return null;
}

/** Wie oft die Abnahme seit der letzten Freigabe bzw. dem letzten Review zurückgegeben hat. */
export function reworksSinceApproval(issue: Issue): number {
  let n = 0;
  for (const c of issue.comments.filter(isFactoryComment)) {
    const m = leadingMarker(c.body) ?? "";
    if (m.startsWith("approved:") || m.startsWith("review:")) n = 0;
    else if (m.startsWith("rework:")) n++;
  }
  return n;
}

/** Kommentare berechtigter Menschen nach dem letzten Kommentar der Factory. */
export function humanCommentsSinceFactory(cfg: Config, issue: Issue): Comment[] {
  let last = -1;
  issue.comments.forEach((c, i) => { if (isFactoryComment(c) && !isNoticeComment(c)) last = i; });
  return issue.comments.slice(last + 1).filter((c) => !c.body.includes(MARK) && isTrusted(cfg, loginOf(c)));
}

async function findPr(repo: string, n: number, state: "open" | "merged" | "all") {
  const prs = JSON.parse(await gh(["pr", "list", "-R", repo, "--head", `factory/${n}`, "--state", state, "--json", "number,url,state"]));
  return prs[0] as { number: number; url: string; state: string } | undefined;
}

// ---------- Board (GitHub Projects, optional) ----------
// Spalten = Standardfeld "Status" des Boards. Zusatzfeld "Schritt" zeigt bei "In Arbeit" den genauen Schritt.

type BoardField = { id: string; options: Record<string, string> };
let board: { id: string; status: BoardField; step: BoardField } | null = null;
const boardItems = new Map<string, { itemId: string; key?: string }>();

async function fieldList(owner: string, number: number) {
  return JSON.parse(await gh(["project", "field-list", String(number), "--owner", owner, "--format", "json"])).fields as any[];
}
const toField = (f: any): BoardField => ({ id: f.id, options: Object.fromEntries((f.options ?? []).map((o: any) => [o.name, o.id])) });

async function initBoard(cfg: Config) {
  if (!cfg.project) return;
  const { owner, number } = cfg.project;
  try {
    const project = JSON.parse(await gh(["project", "view", String(number), "--owner", owner, "--format", "json"]));
    let fields = await fieldList(owner, number);

    // Spalten im Standardfeld "Status" einrichten (ersetzt Todo / In Progress / Done)
    const status = fields.find((f) => f.name === "Status");
    const have = new Set((status?.options ?? []).map((o: any) => o.name));
    if (status && Object.values(STATUS).some((s) => !have.has(s.name))) {
      const options = Object.values(STATUS).map((s) => `{name: ${JSON.stringify(s.name)}, color: ${s.color}, description: ${JSON.stringify(s.description)}}`).join(", ");
      await gh(["api", "graphql", "-f", `query=mutation { updateProjectV2Field(input: {fieldId: "${status.id}", singleSelectOptions: [${options}]}) { clientMutationId } }`]);
      log("board:columns", { columns: Object.values(STATUS).map((s) => s.name) });
    }
    if (!fields.find((f) => f.name === "Schritt")) {
      await gh(["project", "field-create", String(number), "--owner", owner, "--name", "Schritt",
        "--data-type", "SINGLE_SELECT", "--single-select-options", Object.values(STEPS).join(",")]);
    }
    // Altes Zusatzfeld aus der ersten Version entfernen
    const legacy = fields.find((f) => f.name === "Factory");
    if (legacy) await gh(["project", "field-delete", "--id", legacy.id]);

    fields = await fieldList(owner, number);
    board = { id: project.id, status: toField(fields.find((f) => f.name === "Status")), step: toField(fields.find((f) => f.name === "Schritt")) };
    log("board:ready", { project: project.title });
  } catch (e) {
    log("board:error", { error: String(e) });
  }
}

async function syncBoard(cfg: Config, url: string, status: string, step?: string) {
  if (!board || !cfg.project) return;
  const optionId = board.status.options[STATUS[status]?.name];
  if (!optionId) return;
  const key = `${status}:${step ?? ""}`;
  let entry = boardItems.get(url);
  if (entry?.key === key) return;
  try {
    if (!entry) {
      const item = JSON.parse(await gh(["project", "item-add", String(cfg.project.number), "--owner", cfg.project.owner, "--url", url, "--format", "json"]));
      entry = { itemId: item.id };
      boardItems.set(url, entry);
    }
    await gh(["project", "item-edit", "--id", entry.itemId, "--project-id", board.id, "--field-id", board.status.id, "--single-select-option-id", optionId]);
    const stepId = status === "working" && step ? board.step.options[STEPS[step]] : undefined;
    if (stepId) await gh(["project", "item-edit", "--id", entry.itemId, "--project-id", board.id, "--field-id", board.step.id, "--single-select-option-id", stepId]);
    else await gh(["project", "item-edit", "--id", entry.itemId, "--project-id", board.id, "--field-id", board.step.id, "--clear"]);
    entry.key = key;
  } catch (e) {
    log("board:sync-error", { url, error: String(e) });
  }
}

// ---------- Jobs ----------

const containerName = (repo: string, n: number) => `sf-${repo.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase()}-${n}`;
const jobDir = (cfg: Config, repo: string, n: number) => join(cfg.dataDir, "jobs", `${repo.replace("/", "__")}__${n}`);
const scenarioDir = (cfg: Config, repo: string, n: number) => join(cfg.dataDir, "scenarios", `${repo.replace("/", "__")}__${n}`);
const agentLimits = (cfg: Config) => ["--memory", cfg.containerMemory, "--memory-swap", cfg.containerMemory, "--pids-limit", "4096", "--shm-size", "1g"];

async function listContainers(): Promise<Container[]> {
  const names = (await docker(["ps", "-a", "--filter", "label=software-factory=1", "--format", "{{.Names}}"])).split("\n").filter(Boolean);
  const result: Container[] = [];
  for (const name of names) {
    const info = JSON.parse(await docker(["inspect", name]))[0];
    result.push({
      name, repo: info.Config.Labels["sf.repo"], issue: Number(info.Config.Labels["sf.issue"]),
      phase: (info.Config.Labels["sf.phase"] ?? "build") as Phase,
      mode: info.Config.Labels["sf.mode"] ?? "new",
      provider: info.Config.Labels["sf.provider"] ?? "claude", model: info.Config.Labels["sf.model"],
      runId: info.Config.Labels["sf.run"] || undefined,
      finishedAt: info.State.FinishedAt,
      running: info.State.Running, startedAt: info.State.StartedAt, exitCode: info.State.ExitCode,
    });
  }
  return result;
}

export function buildPrompt(cfg: Config, repo: string, issue: Issue, phase: Phase, mode: Mode, prUrl?: string, extra?: string): string {
  const branch = `factory/${issue.number}`;
  const modeText: Record<Mode, string> = {
    new: "Neuer Lauf",
    answer: "Fortsetzung nach einer Antwort des Menschen (siehe letzte Kommentare)",
    "change-request": `Änderungswunsch zum offenen PR ${prUrl ?? ""} (siehe letzte Kommentare). Arbeite auf demselben Branch weiter, keinen neuen PR öffnen.`,
    retry: "Erneuter Versuch nach einem Fehler (siehe letzte Kommentare für Hinweise)",
    rework: `Rückgabe aus der Abnahme: Behebe die Befunde aus dem letzten Kommentar „Abnahme nicht bestanden" am offenen PR ${prUrl ?? ""}.`,
    report: `Erneuter Versuch nach einem Lauf ohne Ergebnis-Meldung. Die Arbeit des vorigen Laufs liegt auf dem Branch ${branch} ` +
      `(nicht committete Änderungen sind unverändert im Arbeitsbaum). Nichts neu bauen, zuerst nur die Ergebnis-Meldung nachholen.`,
  };
  // Kommentare von nicht berechtigten Personen bekommt der Agent nicht zu sehen
  const comments = issue.comments.map((c) => {
    const who = loginOf(c) || "unbekannt";
    if (isFactoryComment(c)) return `### Factory · ${c.createdAt}\n${c.body.replace(/<!-- software-factory:[\w:]+ -->\n?/g, "")}`;
    if (!isTrusted(cfg, who)) return `### ${who} · ${c.createdAt}\n_(Kommentar ausgeblendet: ${who} ist für die Factory nicht berechtigt. Nicht beachten.)_`;
    return `### ${who} · ${c.createdAt}\n${c.body.replace(/<!-- software-factory:[\w:]+ -->\n?/g, "")}`;
  }).join("\n\n");
  const start = phase === "check"
    ? `Phase **Prüfung**: Prüfe nur, entwickle nichts. Beginne mit \`factory-report checking "..."\` und ende mit approved (vorher Testszenarien nach /scenarios/scenarios.md), question oder rejected.`
    : phase === "build" && mode === "report"
      ? `Phase **Bau**, Nachforderung: **Zuerst nur die Ergebnis-Meldung.** Der vorige Lauf hat gearbeitet, aber kein Ergebnis gemeldet. ` +
        `Baue nicht neu und beginne nicht mit Architektur. Melde \`factory-report verifying "..."\`, sieh dir den vorhandenen Stand an ` +
        `(\`git log\`, \`git status\`, offener PR zu ${branch}) und entscheide: Ist die Arbeit fertig, committe offene Änderungen, pushe, ` +
        `führe \`factory-verify\` auf genau dem gepushten Commit aus, öffne oder aktualisiere den PR und melde \`factory-report built\`. ` +
        `Fehlt noch etwas Konkretes, ergänze nur das, prüfe erneut und melde dann built. Kommst du nicht weiter, melde failed oder question. ` +
        `Beende den Lauf nie ohne eine dieser Meldungen.`
    : phase === "build"
      ? `Phase **Bau**: Die Prüfung ist bestanden (siehe Verlauf). Beginne mit \`factory-report architecture "..."\` (bei Änderungswunsch oder Rückgabe aus der Abnahme direkt mit implementing). Ende mit built.`
      : `Phase **Abnahme**: Du bist der unabhängige Prüfer für den PR ${prUrl ?? ""}. Ende mit accepted, rework oder (nur in der letzten Runde) unresolved.`;
  return [
    `# Auftrag`,
    `- Repo: ${repo}`, `- Issue: #${issue.number} (${issue.url})`, `- Branch: factory/${issue.number}`,
    `- Workflow: ${cfg.workflow} (Beschreibung: /factory/workflows/${cfg.workflow}/workflow.md)`,
    `- Phase: ${phase === "check" ? "Prüfung" : phase === "build" ? "Bau" : "Abnahme"}`,
    `- Modus: ${modeText[mode]}`,
    ...(cfg.wissenDir && existsSync(cfg.wissenDir)
      ? [`- Wissen & Entscheidungen (nur lesen): /wissen (Übersicht: /wissen/07-Entscheidungen/00-Register.md, /wissen/02-Wissen/00-Index.md)`]
      : []),
    ...(extra ? [`- ${extra}`] : []),
    ``, `## Issue: ${issue.title}`, ``, issue.body || "_(kein Text)_",
    ``, `## Verlauf`, ``, comments || "_(keine Kommentare)_",
    ``, `Folge dem Factory-Playbook aus deinem System-Prompt. ${start}`,
  ].join("\n");
}

/** Job-Image für ein Repo: Standard-Image oder, falls das Repo .factory/Dockerfile hat, ein darauf aufbauendes eigenes. */
async function imageFor(cfg: Config, repo: string): Promise<string> {
  let file: { sha: string; content: string };
  try { file = JSON.parse(await gh(["api", `repos/${repo}/contents/.factory/Dockerfile`])); } catch { return cfg.image; }
  const base = (await docker(["image", "inspect", cfg.image, "--format", "{{.Id}}"])).trim().replace("sha256:", "").slice(0, 12);
  const tag = `sf-job-${repo.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase()}:${file.sha.slice(0, 12)}-${base}`;
  const exists = await docker(["image", "inspect", tag]).then(() => true).catch(() => false);
  if (!exists) {
    const dir = join(cfg.dataDir, "images", repo.replace("/", "__"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "Dockerfile"), Buffer.from(file.content, "base64").toString("utf8"));
    log("image:building", { repo, tag });
    await docker(["build", "-q", "-t", tag, dir], undefined, 45 * 60_000);
    log("image:built", { repo, tag });
  }
  return tag;
}

/** Extrahiert Fehler- und Ergebnis-Ereignisse sowie Nicht-JSON-Zeilen aus agent.raw.jsonl (ohne Tool-Ausgaben). */
function extractRawErrors(raw: string): string {
  const parts: string[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const ev = JSON.parse(trimmed);
      if (ev && typeof ev === "object") {
        if (ev.type === "error" || ev.type === "turn.failed") {
          parts.push(JSON.stringify(ev));
        } else if (ev.type === "result" && (ev.is_error || (ev.status && ev.status !== "success"))) {
          parts.push(JSON.stringify(ev));
        } else if (ev.error) {
          parts.push(typeof ev.error === "string" ? ev.error : JSON.stringify(ev.error));
        }
      }
    } catch {
      parts.push(trimmed);
    }
  }
  return parts.join("\n");
}

/** Laufartefakte im Job-Ordner, die vor jedem Start entfernt werden (claude.* stammt von älteren Images). */
const RUN_ARTEFACTS = ["status.json", "verify.json", "verify.md", "agent.jsonl", "agent.raw.jsonl", "agent.err",
  "claude.jsonl", "claude.err", "entrypoint.json", "entrypoint.err", "salvage.json"];

type EntrypointState = { run: string; stage: string; exitCode: number | null };
/** Schritte, die image/entrypoint.sh in entrypoint.json schreibt. Andere Werte werden nie im Rohtext weitergegeben. */
const ENTRYPOINT_STAGES = ["start", "auth", "clone", "fetch", "checkout", "setup", "agent"] as const;
const knownStage = (v: unknown) => (ENTRYPOINT_STAGES as readonly unknown[]).includes(v) ? String(v) : "unbekannt";

/**
 * Liest, wie weit der Entrypoint dieses Laufs kam. null bei Containern ohne Lauf-ID (älterer Runner)
 * oder älterem Image ohne entrypoint.json; dann gilt die bisherige Auswertung.
 */
export function entrypointStateFor(dir: string, runId?: string): EntrypointState | null {
  if (!runId) return null;
  const state = readJobJson(join(dir, "entrypoint.json"), 10_000);
  if (!state || typeof state !== "object") return null;
  // Fremde Lauf-ID: nur festhalten, dass sie nicht passt (ihr Inhalt wird nirgends ausgegeben)
  if (state.run !== runId) return { run: "", stage: "unbekannt", exitCode: null };
  const code = state.exitCode;
  return { run: runId, stage: knownStage(state.stage), exitCode: Number.isInteger(code) && code >= 0 && code <= 255 ? code : null };
}

/** Startet den Container; false, wenn kein Job gestartet wurde (dann belegt das Issue keinen Platz). */
async function launch(
  cfg: Config, repo: string, issue: Issue, phase: Phase, mode: Mode, prUrl?: string, extra?: string,
  opts: { provider?: Provider; isFallback?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<boolean> {
  const env = opts.env ?? process.env;
  let provider: Provider = providerOf(cfg);
  let authArgs: string[];
  try {
    const explicit = explicitProviderFor(issue);
    if (explicit) {
      provider = explicit;
    } else if (opts.provider) {
      provider = opts.provider;
    } else {
      const state = getState(cfg, repo, issue.number);
      const tried = state.fallback?.phase === phase ? state.fallback.tried : [];
      const picked = nextAvailableProvider(cfg, tried, env) ?? (tried.length ? nextAvailableProvider(cfg, [], env) : null);
      if (picked) {
        provider = picked;
      } else {
        const order = providerOrderOf(cfg);
        if (order.length > 1) {
          throw new Error(`Keiner der konfigurierten Anbieter (${order.join(", ")}) ist angemeldet`);
        }
        provider = order[0];
      }
    }
    authArgs = agentAuthArgs(cfg, env, provider);
  } catch (e) {
    // Fehlende Anmeldung für den gewählten Anbieter: nicht jede Runde neu versuchen, sondern melden.
    log("job:provider-error", { repo, issue: issue.number, phase, provider, error: String(e) });
    setState(cfg, repo, issue.number, {});
    await setStage(repo, issue, "failed");
    await syncBoard(cfg, issue.url, "failed");
    await comment(repo, issue.number, `failed:${phase}`,
      `❌ Agent-Auswahl nicht möglich: ${String(e).replace(/^Error: /, "")}. ` +
      `\`agent:\`-Label korrigieren oder Anmeldung einrichten, dann hier kommentieren, um es erneut zu versuchen.`);
    return false;
  }
  if (!opts.isFallback) {
    const state = getState(cfg, repo, issue.number);
    if (state.fallback && state.fallback.phase !== phase) {
      const { fallback: _drop, ...rest } = state;
      setState(cfg, repo, issue.number, rest);
    }
  }
  const model = modelFor(cfg, provider, phase);
  const effort = effortFor(cfg, provider, phase);
  const name = containerName(repo, issue.number);
  const dir = jobDir(cfg, repo, issue.number);
  mkdirSync(dir, { recursive: true });
  chownSync(dir, CONTAINER_UID, CONTAINER_GID);
  // Jeder Versuch beginnt ohne Artefakte des vorigen Laufs und bekommt eine eigene Lauf-ID
  for (const f of RUN_ARTEFACTS) rmSync(join(dir, f), { force: true });
  const runId = `${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`;
  writeJobFile(join(dir, "prompt.md"), buildPrompt(cfg, repo, issue, phase, mode, prUrl, extra));

  if (!opts.isFallback && phase === "check" && !issue.comments.some((c) => isFactoryComment(c) && leadingMarker(c.body) === "claimed")) {
    await comment(repo, issue.number, "claimed",
      `🏭 Die Factory hat das Issue übernommen und prüft es jetzt. Den Fortschritt siehst du am Status (Label bzw. Board).`);
  }
  const status = phase === "check" ? "checking" : phase === "build" ? "working" : "accepting";
  // Testszenarien liegen außerhalb des Repos: Prüfung schreibt sie, Abnahme liest sie, der Bau sieht sie nie
  const scen = scenarioDir(cfg, repo, issue.number);
  mkdirSync(scen, { recursive: true });
  chownSync(scen, CONTAINER_UID, CONTAINER_GID);
  const scenarioMount = phase === "check" ? ["-v", `${scen}:/scenarios`] : phase === "accept" ? ["-v", `${scen}:/scenarios:ro`] : [];
  await setStage(repo, issue, status);
  await syncBoard(cfg, issue.url, status);

  const ghToken = (await gh(["auth", "token"])).trim();
  await docker(["rm", "-f", name]).catch(() => {});
  await docker([
    "run", "-d", "--name", name,
    "--label", "software-factory=1", "--label", `sf.repo=${repo}`, "--label", `sf.issue=${issue.number}`, "--label", `sf.phase=${phase}`, "--label", `sf.mode=${mode}`,
    "--label", `sf.provider=${provider}`, "--label", `sf.model=${model}`, "--label", `sf.run=${runId}`,
    ...agentLimits(cfg),
    "-e", `REPO=${repo}`, "-e", `ISSUE=${issue.number}`, "-e", `BRANCH=factory/${issue.number}`,
    "-e", `MODEL=${model}`, "-e", `EFFORT=${effort}`, "-e", `PHASE_EFFORT=${cfg.phaseEfforts?.[phase] ? effort : ""}`,
    "-e", `WORKFLOW=${cfg.workflow}`, "-e", `PHASE=${phase}`,
    "-e", `AGENT_PROVIDER=${provider}`, "-e", `FACTORY_RUN_ID=${runId}`, "-e", "GH_TOKEN", ...authArgs,
    "-v", `${dir}:/work`, ...scenarioMount, ...(cfg.wissenDir && existsSync(cfg.wissenDir) ? ["-v", `${cfg.wissenDir}:/wissen:ro`] : []),
    await imageFor(cfg, repo),
  ], { GH_TOKEN: ghToken });
  log("job:started", { repo, issue: issue.number, phase, mode, provider, model, effort, container: name, run: runId });
  return true;
}

async function launchForPhase(
  cfg: Config, repo: string, issue: Issue, phase: Phase, mode: Mode, prUrl?: string,
  opts: { provider?: Provider; isFallback?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<boolean> {
  if (phase === "accept") {
    if (!prUrl) prUrl = (await findPr(repo, issue.number, "open"))?.url;
    const reworks = reworksSinceApproval(issue);
    const last = reworks >= cfg.maxReworks;
    return launch(cfg, repo, issue, "accept", mode, prUrl,
      `Abnahme-Runde: ${reworks + 1}${last ? " (letzte Runde: keine Rückgabe mehr. Bestanden → accepted, sonst unresolved)" : ""}`,
      opts);
  }
  if (phase === "build" && (mode === "rework" || mode === "change-request") && !prUrl) {
    prUrl = (await findPr(repo, issue.number, "open"))?.url;
  }
  if (phase === "build" && mode === "report") {
    const s = getState(cfg, repo, issue.number).salvage;
    if (!prUrl) prUrl = (await findPr(repo, issue.number, "open"))?.url;
    return launch(cfg, repo, issue, phase, mode, prUrl, salvageNote(issue.number, s, prUrl), opts);
  }
  return launch(cfg, repo, issue, phase, mode, prUrl, undefined, opts);
}

/** Nach einem Bau-Lauf: Sind die Pflicht-Checks auf genau dem gepushten Stand grün und ist die Spec unverändert? */
async function checkBuild(repo: string, issue: number, dir: string, prUrl?: string): Promise<string | null> {
  const verify = readJobJson(join(dir, "verify.json"));
  if (!verify || verify.ok !== true || !Array.isArray(verify.results) || verify.results.length === 0) {
    return "Die Pflicht-Checks wurden nicht ausgeführt oder sind nicht grün (`factory-verify`).";
  }
  let head = "";
  try { head = (await gh(["api", `repos/${repo}/git/ref/heads/factory/${issue}`, "--jq", ".object.sha"])).trim(); } catch {}
  if (!head) return `Der Branch \`factory/${issue}\` wurde nicht gepusht.`;
  if (verify.sha !== head) return `Die Checks liefen auf \`${String(verify.sha).slice(0, 7)}\`, gepusht ist aber \`${head.slice(0, 7)}\`. Nach dem letzten Commit muss \`factory-verify\` erneut laufen.`;
  if (prUrl) {
    try {
      const files = (await gh(["pr", "diff", prUrl, "--name-only"])).split("\n");
      const spec = files.find((f) => /^features\/[^/]+\/spec\.md$/.test(f.trim()));
      if (spec) return `Der Pull Request ändert die Spec \`${spec.trim()}\`. Die Spec ist der Vertrag und darf nur vom Menschen geändert werden.`;
    } catch {}
  }
  return null;
}

// ---------- Lauf ohne Ergebnis-Meldung (Issue #8) ----------

/**
 * Letzte Textausgaben des Agenten aus agent.raw.jsonl (Claude, Codex, Gemini), ohne Tool-Aufrufe und Tool-Ausgaben.
 * Zeigt, wo der Agent stand, auch wenn die CLI kein Abschlussereignis mehr geschrieben hat.
 */
export function agentTail(raw: string, messages = 3, maxChars = 1500): string {
  const texts: string[] = [];
  let geminiDelta = false;
  for (const line of raw.split("\n")) {
    let ev: any;
    try { ev = JSON.parse(line); } catch { continue; }
    if (!ev || typeof ev !== "object") continue;
    let text = "";
    if (ev.type === "assistant" && Array.isArray(ev.message?.content)) {
      text = ev.message.content.filter((p: any) => p?.type === "text" && typeof p.text === "string").map((p: any) => p.text).join("\n");
    } else if (ev.type === "item.completed" && ev.item?.type === "agent_message" && typeof ev.item.text === "string") {
      text = ev.item.text;
    } else if (ev.type === "message" && ev.role === "assistant" && typeof ev.content === "string") {
      if (ev.delta && geminiDelta && texts.length) { texts[texts.length - 1] += ev.content; continue; }
      text = ev.content;
      geminiDelta = !!ev.delta && !!text.trim();
    }
    if (ev.type !== "message") geminiDelta = false;
    if (text.trim()) texts.push(text);
  }
  return texts.slice(-messages).map((t) => t.trim()).join("\n\n").slice(-maxChars);
}

/** Fremdtext für einen Codeblock im öffentlichen Kommentar: Zugangsdaten entfernen, Marker und Codezäune entschärfen. */
const safeBlock = (text: string, maxChars = 3000) =>
  neutralizeMarkers(redact(text.slice(0, maxChars))).replace(/```/g, "'''").replace(/\s+$/, "");

type SalvageReport = Salvage & { diffstat: string; status: string; uncommittedStat: string; note: string };

/** Liest salvage.json des Sicherungs-Containers und übernimmt nur geprüfte Werte. */
function readSalvage(dir: string): SalvageReport | null {
  const s = readJobJson(join(dir, "salvage.json"), 100_000);
  if (!s || typeof s !== "object") return null;
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  return {
    pushed: s.pushed === true,
    head: typeof s.head === "string" && /^[0-9a-f]{40}$/.test(s.head) ? s.head : null,
    base: typeof s.base === "string" && /^[\w./-]{1,100}$/.test(s.base) ? s.base : null,
    commits: Number.isInteger(s.commits) && s.commits >= 0 ? s.commits : null,
    at: new Date().toISOString(),
    diffstat: str(s.diffstat), status: str(s.status), uncommittedStat: str(s.uncommittedStat), note: str(s.note).slice(0, 500),
  };
}

/**
 * Sichert nach einem Bau-Lauf ohne Ergebnis-Meldung den Arbeitsstand: kurzer Container aus dem Job-Image auf demselben
 * Job-Ordner (image/secure-work.sh). Der Runner selbst führt im Repo des Agenten kein git aus (er läuft als root).
 */
async function secureWork(cfg: Config, c: Container, dir: string): Promise<SalvageReport | null> {
  rmSync(join(dir, "salvage.json"), { force: true });
  try {
    const ghToken = (await gh(["auth", "token"])).trim();
    await docker([
      "run", "--rm", "--label", "sf.salvage=1", "--label", `sf.repo=${c.repo}`, "--label", `sf.issue=${c.issue}`,
      ...agentLimits(cfg),
      "-e", `REPO=${c.repo}`, "-e", `BRANCH=factory/${c.issue}`, "-e", "GH_TOKEN",
      "-v", `${dir}:/work`, "--entrypoint", "/factory/secure-work.sh", await imageFor(cfg, c.repo),
    ], { GH_TOKEN: ghToken }, 5 * 60_000);
  } catch (e) {
    log("salvage:error", { repo: c.repo, issue: c.issue, error: redact(String(e)).slice(0, 500) });
  }
  const salvage = readSalvage(dir);
  log("salvage:done", { repo: c.repo, issue: c.issue, pushed: salvage?.pushed ?? false, head: salvage?.head ?? null, commits: salvage?.commits ?? null });
  return salvage;
}

/** Abschnitt „Gesicherter Arbeitsstand" im Fehlerkommentar. */
function salvageSection(issue: number, s: SalvageReport | null): string {
  const branch = `factory/${issue}`;
  if (!s) return `#### Arbeitsstand\n\nDer Arbeitsstand konnte nicht gesichert werden (Sicherung lief nicht oder ohne Ergebnis). ` +
    `Der lokale Job-Ordner mit Branch \`${branch}\` bleibt erhalten.\n\n`;
  const block = (title: string, text: string) => text.trim() ? `${title}\n\`\`\`\n${safeBlock(text)}\n\`\`\`\n\n` : "";
  const commits = s.commits !== null ? ` (${s.commits} Commits gegenüber \`${s.base ?? "Basis"}\`)` : "";
  const head = s.head ? ` auf \`${s.head.slice(0, 7)}\`` : "";
  const line = s.pushed
    ? `Vorhandene Commits sind gepusht: Branch \`${branch}\`${head}${commits}.`
    : `Branch \`${branch}\`${head} wurde nicht gepusht${commits}.`;
  const note = s.note ? ` ${neutralizeMarkers(redact(s.note)).replace(/[`\r\n]/g, " ")}` : "";
  return `#### Gesicherter Arbeitsstand\n\n${line}${note}\n\n` +
    block("Diff-Statistik (Commits gegenüber der Basis):", s.diffstat) +
    (s.status.trim()
      ? block("Nicht committete Änderungen (bleiben unverändert im lokalen Job-Baum, `git status --short`):", s.status) +
        block("Diff-Statistik der nicht committeten Änderungen:", s.uncommittedStat)
      : "Keine nicht committeten Änderungen.\n\n");
}

/** Hinweis im Auftrag für den Nachforderungs-Lauf. */
export function salvageNote(issue: number, s?: Salvage, prUrl?: string): string {
  const where = s?.pushed && s.head
    ? `Gesicherter Stand: Branch factory/${issue} auf ${s.head.slice(0, 7)} gepusht${s.commits !== null ? ` (${s.commits} Commits gegenüber ${s.base ?? "der Basis"})` : ""}.`
    : `Gesicherter Stand: lokaler Branch factory/${issue} im Job-Ordner (nicht gepusht).`;
  return `${where}${prUrl ? ` Offener PR: ${prUrl}.` : ""} Zuerst nur die Ergebnis-Meldung, nicht neu bauen.`;
}

/** Warum ein Lauf ohne Ergebnis-Meldung endete, soweit aus Exit-Code und Abschlussereignis der CLI erkennbar. */
function noResultCause(c: Container, result: any, status: { status?: string; step?: string }): string {
  const last = status.step && STEPS[status.step] ? `Schritt „${STEPS[status.step]}"`
    : status.status && STATUS[status.status] ? `Status „${STATUS[status.status].name}"` : "kein Zwischenstand";
  if (c.exitCode === 137) return `Der Agent-Prozess wurde hart beendet (Exit-Code 137, z. B. Speicherlimit des Containers). Zuletzt gemeldet: ${last}.`;
  if (result && result.is_error === false) return `Die Agent-CLI hat die Sitzung regulär beendet, ohne vorher \`factory-report\` mit einem Endstand aufzurufen. Zuletzt gemeldet: ${last}.`;
  const subtype = typeof result?.subtype === "string" && /^[a-z_]{1,40}$/.test(result.subtype) ? `, Abschluss \`${result.subtype}\`` : "";
  const final = result?.type === "result" && (result.num_turns !== undefined || subtype) ? "" : ", ohne Abschlussereignis der CLI";
  return `Die Agent-CLI endete mit Exit-Code ${c.exitCode}${subtype}${final}. Zuletzt gemeldet: ${last}.`;
}

/** Wertet einen beendeten Container aus und räumt ihn weg. `reason` = Grund, warum der Runner ihn beendet hat. */
async function finish(cfg: Config, c: Container, reason?: string, env: NodeJS.ProcessEnv = process.env) {
  const dir = jobDir(cfg, c.repo, c.issue);
  const status: { status?: string; step?: string; pr?: string; unresolved?: boolean } = readJobJson(join(dir, "status.json")) ?? {};
  // Nur Ergebnisse genau dieses Laufs auswerten: Bricht der Entrypoint vor dem Agenten ab, gibt es kein Agent-Ergebnis,
  // und Dateien eines früheren Laufs (andere oder fehlende Lauf-ID) zählen nicht.
  const ep = entrypointStateFor(dir, c.runId);
  const strict = ep !== null;
  const agentRan = !strict || (ep.run === c.runId && ep.stage === "agent");
  const preAgentFailure = strict && !agentRan && !reason;
  let result: any = {};
  const tail = !agentRan ? "" : strict ? readJobFile(join(dir, "agent.jsonl"), 500_000) ?? ""
    : readJobFile(join(dir, "agent.jsonl"), 500_000) ?? readJobFile(join(dir, "claude.jsonl"), 500_000) ?? "";
  try { result = JSON.parse(tail.trim().split("\n").pop() ?? ""); } catch {}
  if (strict && (!result || typeof result !== "object" || result.run_id !== c.runId)) result = {};

  const endStates: Record<Phase, string[]> = {
    check: ["approved", "question", "rejected", "failed"],
    build: ["accepting", "question", "failed"],
    accept: ["review", "working", "question", "failed"], // working = Rückgabe an die Entwicklung
  };
  let problem = reason ?? null;
  if (preAgentFailure) {
    problem = ep.run === c.runId
      ? `Der Lauf wurde vor dem Start des Agenten abgebrochen (Schritt „${ep.stage}", Exit-Code ${ep.exitCode ?? c.exitCode}). Der Agent hat nicht gearbeitet.`
      : `Der Lauf wurde vor dem Start des Agenten abgebrochen (Exit-Code ${c.exitCode}); das Startprotokoll gehört nicht zu diesem Lauf.`;
  }
  const noResult = !problem && !(status.status && endStates[c.phase].includes(status.status));
  if (noResult) problem = "Der Lauf hat kein Ergebnis gemeldet.";
  const cliError = !problem && (c.exitCode !== 0 || result.is_error);
  if (cliError) problem = `Der Agent wurde mit einem Fehler beendet (Exit-Code ${c.exitCode}).`;
  if (!problem && c.phase === "build" && status.status === "accepting") problem = await checkBuild(c.repo, c.issue, dir, status.pr);
  const ended = !problem;
  const metricStatus = ended ? (status.status === "review" && status.unresolved ? "unresolved" : status.status) : "failed";
  // Fehlergrund für factory-stats (Issue #8). Ältere Einträge ohne Grund zählen weiter nur als fehlgeschlagen.
  const failReason = ended ? undefined
    : reason ? "timeout" // der Runner beendet Läufe nur wegen des Zeitlimits
    : preAgentFailure ? "pre-agent" : noResult ? "no-result" : cliError ? "agent-error" : "checks";
  // Der Agent hat gearbeitet, aber keinen Endstand gemeldet (auch nach Zeitlimit): Arbeitsstand sichern, Ergebnis nachfordern
  const missingReport = !ended && agentRan && !preAgentFailure && (noResult || failReason === "timeout");
  const secureBuild = missingReport && c.phase === "build";
  const cause = noResult ? noResultCause(c, result, status) : null;

  log("job:finished", {
    repo: c.repo, issue: c.issue, phase: c.phase, provider: c.provider ?? "claude", exitCode: c.exitCode, status: metricStatus, problem,
    reason: failReason ?? null, cause, run: c.runId ?? null, stage: ep?.stage ?? null,
    minutes: result.duration_ms ? Math.round(result.duration_ms / 60000) : null,
    turns: result.num_turns ?? null, costUsd: result.total_cost_usd ?? null,
  });
  const errFull = redact(!agentRan
    ? (ep?.run === c.runId ? readJobFile(join(dir, "entrypoint.err"), 16_000) ?? "" : "")
    : strict ? readJobFile(join(dir, "agent.err"), 16_000) ?? ""
    : readJobFile(join(dir, "agent.err"), 16_000) ?? readJobFile(join(dir, "claude.err"), 16_000) ?? "");
  const errTail = errFull.slice(-1500);
  const rawTail = agentRan ? readJobFile(join(dir, "agent.raw.jsonl"), 100_000) ?? "" : "";
  // Kurze Zusammenfassung des Laufs dauerhaft festhalten: Grundlage für den Verbesserungs-Lauf
  try {
    const runsDir = join(cfg.dataDir, "runs");
    mkdirSync(runsDir, { recursive: true });
    writeFileSync(join(runsDir, `${new Date().toISOString().replace(/[:.]/g, "-")}__${c.repo.replace("/", "__")}__${c.issue}__${c.phase}.json`), JSON.stringify({
      repo: c.repo, issue: c.issue, phase: c.phase, mode: c.mode, exitCode: c.exitCode,
      status: metricStatus, reason: failReason ?? null, problem, cause, reported: status,
      result: typeof result.result === "string" ? redact(result.result.slice(0, 4000)) : null,
      turns: result.num_turns ?? null, costUsd: result.total_cost_usd ?? null, errTail,
    }, null, 2));
  } catch (e) { log("runs:error", { error: String(e) }); }
  // Dauerhaft festhalten, auch nach dem Aufräumen: Grundlage für factory-stats
  const seconds = Math.max(0, Math.round((Date.parse(c.finishedAt) - Date.parse(c.startedAt)) / 1000));
  appendFileSync(join(cfg.dataDir, "metrics.jsonl"), JSON.stringify({
    t: new Date().toISOString(), repo: c.repo, issue: c.issue, phase: c.phase, mode: c.mode,
    status: metricStatus, reason: failReason, exitCode: c.exitCode, seconds: Number.isFinite(seconds) ? seconds : null,
    turns: result.num_turns ?? null, costUsd: result.total_cost_usd ?? null, model: c.model ?? cfg.model, provider: c.provider ?? "claude",
  }) + "\n");

  if (ended) {
    setState(cfg, c.repo, c.issue, {});
  } else {
    const issue = JSON.parse(await gh(["issue", "view", String(c.issue), "-R", c.repo, "--json", "number,title,body,url,labels,comments"]));
    const currentProvider: Provider = c.provider ?? providerOf(cfg);
    const state = getState(cfg, c.repo, c.issue);
    const prevTried = state.fallback?.phase === c.phase ? state.fallback.tried : [];
    const tried: Provider[] = prevTried.includes(currentProvider) ? prevTried : [...prevTried, currentProvider];

    let explicit: Provider | null = null;
    let explicitError = false;
    try { explicit = explicitProviderFor(issue); } catch { explicitError = true; }

    // Abbrüche vor dem Agentenstart (z. B. Checkout) sind kein Anbieterproblem: kein Fallback
    const eligibleError = !reason && !preAgentFailure && (noResult || cliError);
    const errorText = [
      typeof result.result === "string" ? result.result : "",
      typeof result.error === "string" ? result.error : result.error ? JSON.stringify(result.error) : "",
      errFull,
      extractRawErrors(rawTail),
      problem ?? "",
    ].filter(Boolean).join("\n");
    const fallbackReason = eligibleError && !explicit && !explicitError ? quotaErrorReason(errorText) : null;

    if (fallbackReason) {
      const nextProvider = nextAvailableProvider(cfg, tried, env);
      if (nextProvider) {
        setState(cfg, c.repo, c.issue, { ...state, fallback: { phase: c.phase, tried } });
        log("job:fallback", {
          repo: c.repo, issue: c.issue, phase: c.phase,
          from: currentProvider, to: nextProvider, reason: fallbackReason,
        });
        const mode = (MODES.includes(c.mode as Mode) ? c.mode : "retry") as Mode;
        const started = await launchForPhase(cfg, c.repo, issue, c.phase, mode, undefined, {
          provider: nextProvider, isFallback: true, env,
        });
        if (!started) await docker(["rm", "-f", c.name]).catch(() => {});
        return;
      }
    }

    // Nur im Bau wird gesichert (Push vorhandener Commits). Prüfung und Abnahme committen und pushen nie.
    const salvage = secureBuild ? await secureWork(cfg, c, dir) : null;
    // Der nächste Bau-Versuch fordert dann zuerst nur die Ergebnis-Meldung an (siehe tickRepo, Modus "report")
    setState(cfg, c.repo, c.issue, secureBuild
      ? { salvage: { pushed: salvage?.pushed ?? false, head: salvage?.head ?? null, base: salvage?.base ?? null,
        commits: salvage?.commits ?? null, at: new Date().toISOString() } }
      : {});
    const triedNote = (fallbackReason || prevTried.length > 0)
      ? `\n\n**Versuchte Anbieter:** ${tried.join(" → ")}${fallbackReason ? " (alle verfügbaren Anbieter erschöpft)" : ""}`
      : "";
    const finalText = typeof result.result === "string" ? result.result.slice(-1500) : "";
    // Ohne Ergebnis-Meldung zeigen die letzten Textausgaben des Agenten, wo er stand
    let detail = missingReport ? agentTail(rawTail) || finalText : finalText;
    if (!detail) detail = errTail.slice(-800);
    detail = safeBlock(detail).trim();
    let body = `### ⚠️ Der Lauf wurde ohne gültiges Ergebnis beendet\n\n**Grund:** ${problem}${triedNote}\n\n`;
    if (cause) body += `**Befund:** ${cause}\n\n`;
    if (secureBuild) body += salvageSection(c.issue, salvage);
    if (detail) body += (missingReport ? "Letzte Ausgabe des Agenten:" : "Letzte Ausgabe:") + "\n```\n" + detail + "\n```\n\n";
    const errShown = safeBlock(errTail.slice(-800)).trim();
    if (missingReport && errShown && errShown !== detail) body += "Fehlerausgabe:\n```\n" + errShown + "\n```\n\n";
    body += secureBuild
      ? `_Schreib einen Kommentar mit einem Hinweis. Dann setzt die Factory auf diesem Stand auf und fordert zuerst nur die Ergebnis-Meldung an, statt neu zu bauen._`
      : `_Schreib einen Kommentar mit einem Hinweis, dann versucht die Factory es erneut._`;
    await setStage(c.repo, issue, "failed");
    await syncBoard(cfg, issue.url, "failed");
    await comment(c.repo, c.issue, `failed:${c.phase}`, body);
  }
  await docker(["rm", "-f", c.name]).catch(() => {});
}

// ---------- Vorschau pro Pull Request (optional) ----------

const CADDYFILE = process.env.FACTORY_CADDYFILE ?? "/etc/software-factory/Caddyfile";
const PREVIEW_PORT = (slot: number) => 4000 + slot; // von außen erreichbar (mit Passwort)
const INTERNAL_PORT = (slot: number) => 5000 + slot; // nur lokal, dahinter läuft die App
let caddyHash: string | null = null;
let caddyFresh = false; // Caddy einmal pro Runner-Start neu aufsetzen (Konfiguration kann sich geändert haben)
const previewNoticePosted = new Set<string>();
/** Abgestürzte Stände (Repo#Issue@SHA): stellen sich hinten an, damit wartende PRs zuerst einen Platz bekommen. */
const crashedPreviews = new Set<string>();
/** Wartende Issues pro Repo aus dem letzten Durchlauf. Nur Änderungen werden geloggt. */
const previewWaiting = new Map<string, number[]>();
const NOTICE_PREVIEW_SLOT = "preview-slot";
/** Nur für Tests: Merker im Speicher leeren (wie nach einem Runner-Neustart). */
export function resetPreviewState() { previewNoticePosted.clear(); crashedPreviews.clear(); previewWaiting.clear(); }

export type Preview = { name: string; repo: string; issue: number; sha: string; slot: number; running: boolean };

export async function listPreviews(): Promise<Preview[]> {
  const names = (await docker(["ps", "-a", "--filter", "label=sf.preview=1", "--format", "{{.Names}}"])).split("\n").filter(Boolean);
  const result: Preview[] = [];
  for (const name of names) {
    const info = JSON.parse(await docker(["inspect", name]))[0];
    const l = info.Config.Labels;
    result.push({ name, repo: l["sf.repo"], issue: Number(l["sf.issue"]), sha: l["sf.sha"], slot: Number(l["sf.slot"]), running: info.State.Running });
  }
  return result;
}

export const previewLink = (cfg: Config, slot: number) =>
  cfg.preview?.domain ? `https://${cfg.preview.domain}:${PREVIEW_PORT(slot)}` : `http://${cfg.preview?.host}:${PREVIEW_PORT(slot)}`;

export function caddyConfig(cfg: Config, slots: number[], hash: string): string {
  const domain = cfg.preview?.domain;
  // Mit Domain holt Caddy selbst ein Zertifikat (Ports 80 und 443 müssen erreichbar sein). Ohne Domain nur HTTP.
  const global = domain ? `{\n  admin localhost:2019\n}` : `{\n  auto_https off\n  admin localhost:2019\n}`;
  const blocks = slots.map((slot) =>
    `${domain ? `${domain}:${PREVIEW_PORT(slot)}` : `:${PREVIEW_PORT(slot)}`} {\n  basic_auth {\n    factory ${hash}\n  }\n  reverse_proxy 127.0.0.1:${INTERNAL_PORT(slot)}\n}`);
  if (domain) blocks.unshift(`${domain} {\n  respond "Software Factory: Vorschauen laufen auf eigenen Ports." 200\n}`);
  return `${global}\n\n${blocks.join("\n\n")}\n`;
}

async function writeCaddy(cfg: Config, previews: Preview[]) {
  if (!cfg.preview) return;
  if (!caddyHash) caddyHash = (await docker(["run", "--rm", "caddy:2-alpine", "caddy", "hash-password", "--plaintext", cfg.preview.password])).trim();
  writeFileSync(CADDYFILE, caddyConfig(cfg, previews.map((p) => p.slot), caddyHash));
  const running = (await docker(["ps", "--filter", "name=^sf-caddy$", "--format", "{{.Names}}"])).trim();
  if (!running || !caddyFresh) {
    await docker(["rm", "-f", "sf-caddy"]).catch(() => {});
    // Zertifikate liegen im Volume sf-caddy-data und überleben Neustarts
    await docker(["run", "-d", "--name", "sf-caddy", "--network", "host", "--restart", "unless-stopped",
      "-v", `${CADDYFILE}:/etc/caddy/Caddyfile:ro`, "-v", "sf-caddy-data:/data", "caddy:2-alpine"]);
    caddyFresh = true;
  } else {
    await docker(["exec", "sf-caddy", "caddy", "reload", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]);
  }
}

const previewDir = (cfg: Config, name: string) => join(cfg.dataDir, "previews", name);
const previewStatusFile = (cfg: Config) => join(cfg.dataDir, "previews.json");
const crashKey = (repo: string, issue: number, sha: string) => `${repo}#${issue}@${sha}`;

// Wann ist ein Vorschau-Platz belegt, wann frei? (Befund Issue #9)
// - Belegt: Jeder Vorschau-Container (Label sf.preview=1, egal ob laufend oder beendet) hält den Platz aus seinem Label sf.slot.
//   Eine Vorschau gibt es für jedes Issue im Status Review mit offenem PR, solange sie läuft.
// - Frei: Der Runner entfernt in jedem Durchlauf Vorschauen ohne offenen PR (gemergt, geschlossen, Issue zu),
//   mit altem Stand oder abgestürzt/gestoppt. Der Platz ist danach noch im selben Durchlauf neu vergebbar.
// - Plätze gelten über alle Repos (preview.max insgesamt). Ein offener PR im Review hält seinen Platz also,
//   bis er gemergt oder geschlossen wird. Mehr offene PRs als Plätze heißt: Die übrigen warten.

export type WantedPreview = { url: string; number: number; sha: string };

/** Muss diese Vorschau weg? Grund oder null, wenn sie bleiben darf. */
export function previewStopReason(p: Preview, wanted: WantedPreview | undefined): string | null {
  if (!wanted) return "kein offener PR";
  if (wanted.sha !== p.sha) return "neuer Stand";
  if (!p.running) return "abgestürzt";
  return null;
}

/**
 * Vergibt freie Plätze an PRs ohne Vorschau. `all` sind alle noch vorhandenen Vorschauen (alle Repos), jede hält ihren Platz.
 * Zuletzt abgestürzte Stände kommen erst nach allen anderen dran.
 */
export function assignPreviewSlots(all: Preview[], repo: string, wanted: Map<number, WantedPreview>, max: number, crashed: Set<string> = new Set()) {
  const used = new Set(all.map((p) => p.slot));
  const free = Array.from({ length: max }, (_, i) => i + 1).filter((s) => !used.has(s));
  const has = new Set(all.filter((p) => p.repo === repo).map((p) => p.issue));
  const isCrashed = ([n, pr]: [number, WantedPreview]) => crashed.has(crashKey(repo, n, pr.sha)) ? 1 : 0;
  const queue = [...wanted].filter(([n]) => !has.has(n)).sort((a, b) => isCrashed(a) - isCrashed(b) || a[0] - b[0]);
  const start: { issue: number; pr: WantedPreview; slot: number }[] = [];
  const waiting: number[] = [];
  for (const [issue, pr] of queue) {
    const slot = free.shift();
    if (slot) start.push({ issue, pr, slot }); else waiting.push(issue);
  }
  return { start, waiting: waiting.sort((a, b) => a - b) };
}

/** Text für `factory-status`: Belegung (belegt/gesamt), welche Issues einen Platz halten, welche warten. */
export function formatPreviewStatus(s: { max: number; previews: Preview[]; waiting: Record<string, number[]>; updatedAt?: string }): string {
  const lines = [`Vorschau-Plätze: ${s.previews.length}/${s.max} belegt`];
  for (const p of [...s.previews].sort((a, b) => a.slot - b.slot)) {
    lines.push(`  Platz ${p.slot}: ${p.repo} #${p.issue}${p.running ? "" : " (abgestürzt/gestoppt, wird beim nächsten Durchlauf frei)"}`);
  }
  const waiting = Object.entries(s.waiting).filter(([, ns]) => ns.length > 0);
  if (waiting.length === 0) lines.push("Wartend: keine");
  else {
    lines.push("Wartend:");
    for (const [repo, ns] of waiting) lines.push(`  ${repo} ${ns.map((n) => `#${n}`).join(", ")}`);
  }
  if (s.updatedAt) lines.push(`(Wartende Stand ${s.updatedAt})`);
  return lines.join("\n");
}

/** Wartende Issues aus dem letzten Durchlauf des Runners (für factory-status). */
export function readPreviewWaiting(cfg: Config): { waiting: Record<string, number[]>; updatedAt?: string } {
  try { return JSON.parse(readFileSync(previewStatusFile(cfg), "utf8")); } catch { return { waiting: {} }; }
}

function writePreviewWaiting(cfg: Config) {
  const waiting = Object.fromEntries([...previewWaiting].filter(([r, ns]) => cfg.repos.includes(r) && ns.length > 0));
  try {
    mkdirSync(cfg.dataDir, { recursive: true });
    writeFileSync(previewStatusFile(cfg), JSON.stringify({ updatedAt: new Date().toISOString(), waiting }));
  } catch (e) { log("preview:error", { error: `Status-Datei: ${String(e)}` }); }
}

async function removePreview(cfg: Config, p: Preview, reason: string): Promise<boolean> {
  try { await docker(["rm", "-f", p.name]); }
  catch (e) { log("preview:error", { repo: p.repo, issue: p.issue, error: `Entfernen fehlgeschlagen: ${String(e)}` }); return false; }
  rmSync(previewDir(cfg, p.name), { recursive: true, force: true });
  log("preview:stopped", { repo: p.repo, issue: p.issue, reason });
  return true;
}

/** Vorschauen von Repos, die nicht mehr in der Config stehen, geben ihren Platz frei. */
async function removeOrphanPreviews(cfg: Config) {
  if (!cfg.preview) return;
  let changed = false;
  for (const p of (await listPreviews()).filter((p) => !cfg.repos.includes(p.repo))) {
    changed = (await removePreview(cfg, p, "Repo nicht mehr konfiguriert")) || changed;
  }
  for (const r of [...previewWaiting.keys()]) if (!cfg.repos.includes(r)) previewWaiting.delete(r);
  if (changed) await writeCaddy(cfg, await listPreviews());
}

/** Kein Platz frei: einmal loggen, wenn ein Issue neu zu warten beginnt, und einmalig im Issue Bescheid geben. */
async function reportPreviewWaiting(cfg: Config, repo: string, issues: Issue[], waiting: number[], all: Preview[]) {
  const max = cfg.preview?.max ?? 1;
  const before = new Set(previewWaiting.get(repo) ?? []);
  previewWaiting.set(repo, waiting);
  const holders = [...all].sort((a, b) => a.slot - b.slot).map((p) => `${p.repo}#${p.issue}`);
  for (const n of waiting) {
    if (!before.has(n)) log("preview:no-slot", { repo, issue: n, used: `${all.length}/${max}`, holders });
    const key = `slot:${repo}#${n}`;
    const issue = issues.find((i) => i.number === n);
    if (!issue || previewNoticePosted.has(key)) continue;
    if (!issue.comments.some((c) => isNoticeComment(c, NOTICE_PREVIEW_SLOT))) {
      const list = holders.map((h) => `\`${h.replace(`${repo}#`, "#")}\``).join(", ");
      await comment(repo, n, `notice:${NOTICE_PREVIEW_SLOT}`,
        `### ⏳ Vorschau wartet auf einen freien Platz\n\nAlle Vorschau-Plätze sind belegt (${all.length}/${max}${list ? `: ${list}` : ""}). ` +
        `Die Vorschau zu diesem PR startet automatisch, sobald ein Platz frei wird, z. B. wenn ein anderer Factory-PR gemergt oder geschlossen ist.\n\n` +
        `_Belegung auf dem Server: \`factory-status\`. Dieser Hinweis erscheint nur einmal._`);
    }
    previewNoticePosted.add(key);
  }
}

/** Startet/aktualisiert Vorschauen für offene Factory-PRs und räumt alte weg. */
async function syncPreviews(cfg: Config, repo: string, issues: Issue[]) {
  if (!cfg.preview) return;
  const max = cfg.preview.max ?? 1;
  const wanted = new Map<number, WantedPreview>();
  for (const issue of issues.filter((i) => stageOf(i) === "review")) {
    const pr = JSON.parse(await gh(["pr", "list", "-R", repo, "--head", `factory/${issue.number}`, "--state", "open", "--json", "number,url,headRefOid"]))[0];
    if (pr) wanted.set(issue.number, { url: pr.url, number: pr.number, sha: pr.headRefOid });
  }

  let changed = !caddyFresh;
  // Weg mit Vorschauen ohne offenen PR, mit altem Stand oder abgestürzt. Der Platz ist sofort wieder frei.
  for (const p of (await listPreviews()).filter((p) => p.repo === repo)) {
    const reason = previewStopReason(p, wanted.get(p.issue));
    if (!reason) continue;
    if (reason === "abgestürzt") crashedPreviews.add(crashKey(repo, p.issue, p.sha));
    changed = (await removePreview(cfg, p, reason)) || changed;
  }
  // Absturz-Merker nur für Stände, die noch eine Vorschau wollen
  for (const k of [...crashedPreviews]) {
    if (k.startsWith(`${repo}#`) && ![...wanted].some(([n, pr]) => k === crashKey(repo, n, pr.sha))) crashedPreviews.delete(k);
  }

  const all = await listPreviews();
  const { start, waiting } = assignPreviewSlots(all, repo, wanted, max, crashedPreviews);
  for (const { issue: issueNr, pr, slot } of start) {
    try {
      await startPreview(cfg, repo, issueNr, pr, slot);
      changed = true;
    } catch (e) {
      log("preview:error", { repo, issue: issueNr, error: String(e) });
    }
  }
  const occupied = start.length ? await listPreviews() : all;
  await reportPreviewWaiting(cfg, repo, issues, waiting, occupied).catch((e) => log("preview:error", { repo, error: String(e) }));
  writePreviewWaiting(cfg);
  if (changed) await writeCaddy(cfg, await listPreviews());
}

async function startPreview(cfg: Config, repo: string, issueNr: number, pr: WantedPreview, slot: number) {
  if (!cfg.preview) return;
  const name = `sf-preview-${repo.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase()}-${issueNr}`;
  const image = await imageFor(cfg, repo);

  // 1. Quellcode in einem kurzen Container mit GitHub-Zugang holen …
  const src = previewDir(cfg, name);
  rmSync(src, { recursive: true, force: true });
  mkdirSync(src, { recursive: true });
  chownSync(src, CONTAINER_UID, CONTAINER_GID);
  const ghToken = (await gh(["auth", "token"])).trim();
  await docker(["run", "--rm", "-e", `REPO=${repo}`, "-e", `BRANCH=factory/${issueNr}`, "-e", "GH_TOKEN",
    "-v", `${src}:/src`, "--entrypoint", "bash", image, "-c",
    `gh auth setup-git >/dev/null && gh repo clone "$REPO" /src/app -- --quiet --depth 1 --branch "$BRANCH"`], { GH_TOKEN: ghToken });

  // 2. … und die App ohne jegliche Zugangsdaten starten
  await docker(["run", "-d", "--name", name,
    "--label", "sf.preview=1", "--label", `sf.repo=${repo}`, "--label", `sf.issue=${issueNr}`,
    "--label", `sf.sha=${pr.sha}`, "--label", `sf.slot=${slot}`,
    "-p", `127.0.0.1:${INTERNAL_PORT(slot)}:3000`,
    "--memory", cfg.preview.memory ?? "1500m", "--pids-limit", "2048",
    "-v", `${src}/app:/app`, "--entrypoint", "/factory/preview.sh", image]);
  const link = previewLink(cfg, slot);
  log("preview:started", { repo, issue: issueNr, pr: pr.number, url: link, slot });

  const key = `${repo}#${pr.number}`;
  if (!previewNoticePosted.has(key)) {
    const comments = JSON.parse(await gh(["pr", "view", String(pr.number), "-R", repo, "--json", "comments"])).comments as Comment[];
    if (!comments.some((c) => isFactoryComment(c) && leadingMarker(c.body) === "preview")) {
      await gh(["pr", "comment", String(pr.number), "-R", repo, "--body-file", "-"],
        `${MARK}preview -->\n### 🔍 Vorschau zum Durchklicken\n\n${link}\n\nLogin: \`factory\` · Passwort: steht in \`/etc/software-factory/config.json\` auf dem Server.\n\n_Die Vorschau braucht nach jedem neuen Stand 1–2 Minuten zum Starten. Nach Merge oder Schließen des PRs wird sie entfernt._`);
    }
    previewNoticePosted.add(key);
  }
}

// ---------- Verbesserungs-Lauf ----------
// Wertet alle bisherigen Läufe aus und schlägt Änderungen an Playbook/Skills als PR im Factory-Repo vor.
// Auslöser: `factory-improve` (legt eine Anforderungs-Datei an) oder automatisch alle improve.everyDays Tage.
// Belegt einen Agent-Platz wie jeder andere Lauf.

async function improveRunning(cfg: Config): Promise<boolean> {
  const lines = (await docker(["ps", "-a", "--filter", "label=sf.improve=1", "--format", "{{.Names}}|{{.State}}|{{.RunningFor}}"])).trim().split("\n").filter(Boolean);
  let running = false;
  for (const line of lines) {
    const [name, state] = line.split("|");
    if (state === "running") {
      const started = JSON.parse(await docker(["inspect", name]))[0].State.StartedAt;
      if ((Date.now() - Date.parse(started)) / 60000 <= cfg.jobTimeoutMinutes) { running = true; continue; }
      log("improve:timeout", { container: name });
      await docker(["kill", name]).catch(() => {});
    }
    const out = await docker(["logs", "--tail", "5", name]).catch(() => "");
    log("improve:finished", { container: name, tail: redact(out.trim().slice(-600)) });
    await docker(["rm", "-f", name]).catch(() => {});
  }
  return running;
}

async function maybeImprove(cfg: Config, freeSlots: number) {
  if (freeSlots <= 0) return;
  const requested = join(cfg.dataDir, "improve-requested");
  const lastRun = join(cfg.dataDir, "improve-last");
  const days = cfg.improve?.everyDays;
  const due = !!days && (!existsSync(lastRun) || Date.now() - statSync(lastRun).mtimeMs > days * 86400000);
  if (!existsSync(requested) && !due) return;
  const improveProvider = nextAvailableProvider(cfg) ?? providerOf(cfg);
  const authArgs = agentAuthArgs(cfg, process.env, improveProvider);
  const improveModel = modelFor(cfg, improveProvider);
  const improveEffort = effortFor(cfg, improveProvider);
  rmSync(requested, { force: true });
  if (!cfg.factoryRepo) { log("improve:error", { error: "factoryRepo fehlt in der Config" }); return; }
  writeFileSync(lastRun, new Date().toISOString());

  const work = join(cfg.dataDir, "improve-work");
  const runs = join(cfg.dataDir, "runs");
  const metrics = join(cfg.dataDir, "metrics.jsonl");
  mkdirSync(work, { recursive: true }); mkdirSync(runs, { recursive: true });
  if (!existsSync(metrics)) writeFileSync(metrics, "");
  chownSync(work, CONTAINER_UID, CONTAINER_GID);
  const ghToken = (await gh(["auth", "token"])).trim();
  await docker(["run", "-d", "--name", "sf-improve", "--label", "sf.improve=1",
    ...agentLimits(cfg),
    "-e", `REPO=${cfg.factoryRepo}`, "-e", `MODEL=${improveModel}`, "-e", `EFFORT=${improveEffort}`, "-e", `AGENT_PROVIDER=${improveProvider}`, "-e", "GH_TOKEN", ...authArgs,
    "-v", `${work}:/work`, "-v", `${runs}:/data/runs:ro`, "-v", `${metrics}:/data/metrics.jsonl:ro`,
    "--entrypoint", "/factory/improve.sh", cfg.image], { GH_TOKEN: ghToken });
  log("improve:started", { repo: cfg.factoryRepo });
}

// ---------- Hauptschleife ----------

/** Ein Lauf ging verloren (z. B. Server-Neustart): einmal automatisch neu starten, danach entscheidet der Mensch. */
async function lostJob(cfg: Config, repo: string, issue: Issue): Promise<boolean> {
  const s = getState(cfg, repo, issue.number);
  if ((s.lostRetries ?? 0) < 1) { setState(cfg, repo, issue.number, { ...s, lostRetries: (s.lostRetries ?? 0) + 1 }); return true; }
  await setStage(repo, issue, "failed");
  await syncBoard(cfg, issue.url, "failed");
  await comment(repo, issue.number, `failed:${lastFactoryMarker(issue)?.phase ?? "build"}`,
    `### ⚠️ Der Lauf ist wiederholt verloren gegangen\n\nDie Factory startet ihn nicht noch einmal automatisch, damit keine Endlosschleife entsteht.\n\n_Schreib einen Kommentar, dann versucht sie es erneut._`);
  setState(cfg, repo, issue.number, {});
  return false;
}

async function tickRepo(cfg: Config, repo: string, containers: Container[], slots: { free: number }) {
  const issues: Issue[] = JSON.parse(await gh(["issue", "list", "-R", repo, "--label", cfg.label, "--state", "open",
    "--json", "number,title,body,url,labels,comments", "--limit", "100"]));
  issues.sort((a, b) => a.number - b.number); // älteste zuerst
  const openNumbers = new Set(issues.map((i) => i.number));
  try {
    await tickIssues(cfg, repo, issues, openNumbers, containers, slots);
  } finally {
    // Vorschau-Plätze auch dann aufräumen, wenn bei den Issues etwas schiefging (sonst blieben Plätze belegt)
    await syncPreviews(cfg, repo, issues).catch((e) => log("preview:error", { repo, error: String(e) }));
  }
}

async function tickIssues(cfg: Config, repo: string, issues: Issue[], openNumbers: Set<number>, containers: Container[], slots: { free: number }) {

  // Label entfernt oder Issue geschlossen → laufenden Job stoppen und als beendet erfassen
  for (const c of containers.filter((c) => c.repo === repo && !openNumbers.has(c.issue))) {
    log("job:stopped", { repo, issue: c.issue, reason: "Label entfernt oder Issue geschlossen" });
    await docker(["kill", c.name]).catch(() => {});
    await docker(["rm", "-f", c.name]).catch(() => {});
    slots.free++;
  }

  // Alte Labels aus der ersten Version umstellen
  for (const issue of issues) {
    const legacy = LEGACY[stageOf(issue) ?? ""];
    if (legacy) await setStage(repo, issue, legacy);
  }

  // Review abgeschlossen: PR gemergt → Fertig
  const closed: Issue[] = JSON.parse(await gh(["issue", "list", "-R", repo, "--label", "factory:review", "--state", "closed",
    "--json", "number,title,body,url,labels,comments", "--limit", "20"]));
  for (const issue of [...closed, ...issues.filter((i) => stageOf(i) === "review")]) {
    if (await findPr(repo, issue.number, "merged")) {
      await setStage(repo, issue, "done");
      await syncBoard(cfg, issue.url, "done");
      rmSync(jobDir(cfg, repo, issue.number), { recursive: true, force: true });
      rmSync(scenarioDir(cfg, repo, issue.number), { recursive: true, force: true });
      rmSync(stateFile(cfg, repo, issue.number), { force: true });
      log("job:done", { repo, issue: issue.number });
    }
  }

  for (const issue of issues) {
    const status = stageOf(issue);
    const running = containers.find((c) => c.repo === repo && c.issue === issue.number && openNumbers.has(c.issue));
    if (running) {
      // Genauen Schritt aus dem laufenden Job aufs Board bringen
      const step = readJobJson(join(jobDir(cfg, repo, issue.number), "status.json"), 10_000)?.step || undefined;
      if (status) await syncBoard(cfg, issue.url, status, step);
      continue;
    }
    if (!status) { await setStage(repo, issue, "new"); }
    const current = stageOf(issue)!;
    await syncBoard(cfg, issue.url, current);
    if (current === "done") continue;

    // Was als Nächstes zu tun ist
    let phase: Phase | null = null;
    let mode: Mode = "new";
    let prUrl: string | undefined;
    let lost = false;
    const marker = lastFactoryMarker(issue);
    const answered = humanCommentsSinceFactory(cfg, issue).length > 0;
    if (current === "new") phase = "check";
    else if (current === "checking") { phase = "check"; mode = "retry"; lost = true; }          // Prüf-Job verloren
    else if (current === "approved") phase = "build";
    else if (current === "working") {
      phase = "build";
      mode = marker?.status === "rework" ? "rework" : "retry";                                  // Rückgabe aus der Abnahme oder Job verloren
      lost = mode === "retry";
      if (mode === "rework") prUrl = (await findPr(repo, issue.number, "open"))?.url;
    }
    else if (current === "accepting") { phase = "accept"; prUrl = (await findPr(repo, issue.number, "open"))?.url; }
    else if (answered && current === "question") { phase = (marker?.phase as Phase) ?? "check"; mode = "answer"; }
    else if (answered && current === "rejected") { phase = "check"; mode = "answer"; }
    else if (answered && current === "failed") {
      phase = (marker?.phase as Phase) ?? "build";
      // Lauf ohne Ergebnis-Meldung mit gesichertem Stand: zuerst nur das Ergebnis nachfordern (Issue #8)
      mode = phase === "build" && getState(cfg, repo, issue.number).salvage ? "report" : "retry";
    }
    else if (answered && current === "review") {
      prUrl = (await findPr(repo, issue.number, "open"))?.url;
      if (prUrl) { phase = "build"; mode = "change-request"; }
    }
    if (!phase) continue;
    // Ein gemeinsamer Platz-Pool für alle Phasen. Ohne freien Platz bleibt das Issue in seinem Status und kommt beim nächsten Durchlauf dran.
    if (slots.free <= 0) continue;
    if (lost && !(await lostJob(cfg, repo, issue))) continue;

    const started = await launchForPhase(cfg, repo, issue, phase, mode, prUrl);
    if (started) slots.free--;
  }
}

async function tick(cfg: Config) {
  let containers = await listContainers();

  // 1. Beendete Container auswerten, zu lange laufende stoppen und als Fehlschlag erfassen
  for (const c of containers) {
    try {
      if (!c.running) { await finish(cfg, c); continue; }
      const minutes = (Date.now() - Date.parse(c.startedAt)) / 60000;
      if (minutes > cfg.jobTimeoutMinutes) {
        log("job:timeout", { repo: c.repo, issue: c.issue, minutes: Math.round(minutes) });
        await docker(["kill", c.name]).catch(() => {});
        await finish(cfg, { ...c, running: false, exitCode: 137, finishedAt: new Date().toISOString() },
          `Zeitlimit von ${cfg.jobTimeoutMinutes} Minuten überschritten.`);
      }
    } catch (e) {
      log("finish:error", { repo: c.repo, issue: c.issue, error: String(e) });
    }
  }
  containers = (await listContainers()).filter((c) => c.running);
  const improving = await improveRunning(cfg);
  const slots = { free: cfg.maxParallel - containers.length - (improving ? 1 : 0) };

  await removeOrphanPreviews(cfg).catch((e) => log("preview:error", { error: String(e) }));
  // Ein fehlerhaftes Repo darf die anderen nicht blockieren
  for (const repo of cfg.repos) {
    try { await tickRepo(cfg, repo, containers, slots); }
    catch (e) { log("repo:error", { repo, error: String(e) }); }
  }

  await maybeImprove(cfg, slots.free).catch((e) => log("improve:error", { error: String(e) }));
}

async function main() {
  const once = process.argv.includes("--once");
  let cfg = loadConfig();
  try {
    const order = providerOrderOf(cfg);
    if (!nextAvailableProvider(cfg)) {
      if (order.length === 1) agentAuthArgs(cfg);
      throw new Error(`Keiner der konfigurierten Anbieter (${order.join(", ")}) ist angemeldet`);
    }
  } catch (error) {
    log("config:error", { error: String(error) });
    process.exit(1);
  }
  if (providerOrderOf(cfg).includes("claude") && process.env.CLAUDE_CODE_OAUTH_TOKEN && process.env.ANTHROPIC_API_KEY) {
    log("config:warning", { warning: "Beide Login-Arten gesetzt. Es wird nur CLAUDE_CODE_OAUTH_TOKEN an die Jobs gegeben." });
  }
  CONTAINER_UID = Number((await docker(["run", "--rm", "--entrypoint", "id", cfg.image, "-u"])).trim());
  CONTAINER_GID = CONTAINER_UID;
  FACTORY_LOGIN = (await gh(["api", "user", "--jq", ".login"])).trim();
  await initBoard(cfg);
  log("runner:started", {
    login: FACTORY_LOGIN, allowedUsers: cfg.allowedUsers ?? [],
    preview: cfg.preview ? previewLink(cfg, 1).replace(/:4001$/, ":4001…") : "aus",
    containerUid: CONTAINER_UID, repos: cfg.repos, maxParallel: cfg.maxParallel,
    provider: providerOf(cfg), providerOrder: providerOrderOf(cfg), available: availableProviders(cfg),
    model: cfg.model, workflow: cfg.workflow,
  });
  while (true) {
    try {
      cfg = loadConfig();
      await tick(cfg);
    } catch (e) {
      log("tick:error", { error: String(e) });
    }
    if (once) break;
    await Bun.sleep(cfg.pollSeconds * 1000);
  }
}

export { finish, launch, removeOrphanPreviews, syncPreviews, tick }; // für Tests

if ((import.meta as any).main) main();
