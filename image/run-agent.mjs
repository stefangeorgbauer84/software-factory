#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chmodSync } from "node:fs";
import { agentCommand, redact, resultCollector } from "./agent-utils.mjs";

const provider = process.env.AGENT_PROVIDER ?? "claude";
const work = process.env.FACTORY_WORK ?? "/work";
const playbookPath = process.argv[2] ?? "/factory/playbook.md";
const promptPath = process.argv[3] ?? join(work, "prompt.md");
const workflowDir = `/factory/workflows/${process.env.WORKFLOW ?? "starter-kit"}`;
const started = Date.now();
const collector = resultCollector(provider);
let exitCode = 1;

// Alte Dateien könnten von einem vorigen Agent-Lauf stammen, auch als Symlinks.
for (const name of ["agent.jsonl", "agent.raw.jsonl", "agent.err"]) rmSync(join(work, name), { force: true });
writeFileSync(join(work, "agent.raw.jsonl"), "", { mode: 0o600 });
writeFileSync(join(work, "agent.err"), "", { mode: 0o600 });
try {
  const command = agentCommand(provider, { prompt: readFileSync(promptPath, "utf8"),
    playbook: readFileSync(playbookPath, "utf8"), playbookPath, workflowDir, model: process.env.MODEL,
    effort: process.env.EFFORT, phaseEffort: process.env.PHASE_EFFORT },
    (message) => appendFileSync(join(work, "agent.err"), `[factory] ${message}\n`));
  // Gemini-Login: nur die Anmeldedatei in ein frisches ~/.gemini kopieren, nichts aus dem geteilten Verzeichnis übernehmen.
  const geminiCreds = "/factory/gemini-auth/oauth_creds.json";
  if (provider === "gemini" && !process.env.GEMINI_API_KEY && existsSync(geminiCreds)) {
    const home = join(process.env.HOME, ".gemini");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    cpSync(geminiCreds, join(home, "oauth_creds.json"));
    chmodSync(join(home, "oauth_creds.json"), 0o600);
    writeFileSync(join(home, "settings.json"), JSON.stringify({ security: { auth: { selectedType: "oauth-personal" } } }), { mode: 0o600 });
  }
  if (existsSync(join(workflowDir, "skills"))) {
    const skills = join(process.env.HOME, provider === "claude" ? ".claude" : ".agents", "skills");
    mkdirSync(skills, { recursive: true });
    cpSync(join(workflowDir, "skills"), skills, { recursive: true });
  }
  const child = spawn(command.executable, command.args, {
    stdio: [command.input === null ? "ignore" : "pipe", "pipe", "pipe"],
    env: process.env,
  });
  // Zeilenweise bereinigen, damit auch über mehrere stdout-Chunks verteilte Tokens entfernt werden.
  const output = createInterface({ input: child.stdout });
  const errors = createInterface({ input: child.stderr });
  output.on("line", (line) => {
    appendFileSync(join(work, "agent.raw.jsonl"), redact(line) + "\n");
    try { collector.accept(JSON.parse(line)); } catch { /* Nicht-JSON ist kein erfolgreiches Ergebnis. */ }
  });
  errors.on("line", (line) => appendFileSync(join(work, "agent.err"), redact(line) + "\n"));
  child.stdin?.on("error", (error) => {
    if (error.code !== "EPIPE") appendFileSync(join(work, "agent.err"), redact(String(error)) + "\n");
  });
  if (command.input !== null) child.stdin.end(command.input);
  exitCode = await new Promise((resolve) => {
    child.once("error", (error) => {
      appendFileSync(join(work, "agent.err"), redact(String(error)) + "\n");
      resolve(1);
    });
    child.once("close", (code) => resolve(code ?? 1));
  });
} catch (error) {
  appendFileSync(join(work, "agent.err"), redact(String(error)) + "\n");
}
const result = collector.finish(exitCode, Date.now() - started);
// Lauf-ID vom Runner: nur so ordnet er das Ergebnis eindeutig diesem Versuch zu.
if (process.env.FACTORY_RUN_ID) result.run_id = process.env.FACTORY_RUN_ID;
writeFileSync(join(work, "agent.jsonl"), redact(JSON.stringify(result)) + "\n", { mode: 0o600 });
console.log(`[factory] ${provider} beendet (Exit-Code ${exitCode}, Fehler: ${result.is_error})`);
process.exitCode = result.is_error ? exitCode || 1 : 0;
