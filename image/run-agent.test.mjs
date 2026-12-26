import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { agentCommand, redact, resultCollector } from "./agent-utils.mjs";

const options = { prompt: 'Auftrag mit "Quotes"\nZweite Zeile', playbook: 'Regeln mit "Quotes"\nNächste Regel',
  playbookPath: "/factory/playbook.md", workflowDir: "/factory/workflows/starter-kit", model: "" };

test("Codex erhält Auftrag über stdin und Playbook als zusätzliche Entwickleranweisung", () => {
  const command = agentCommand("codex", options);
  assert.equal(command.input, options.prompt);
  assert.ok(!command.args.includes(options.prompt));
  const instructions = command.args[command.args.indexOf("-c") + 1];
  assert.equal(JSON.parse(instructions.slice("developer_instructions=".length)), options.playbook);
  assert.ok(!command.args.includes("--model"));
  assert.ok(!command.args.includes("--trust")); // mit --ignore-user-config nicht kombinierbar
  assert.throws(() => agentCommand("unbekannt", options), /Unbekannter/);
  const claude = agentCommand("claude", { ...options, model: "opus" });
  assert.equal(claude.args[claude.args.indexOf("--model") + 1], "opus");
  assert.ok(claude.args.includes("--append-system-prompt-file"));
});

test("Claude bekommt --effort nur mit gültigem Wert, Gemini und Codex nie", () => {
  const withEffort = agentCommand("claude", { ...options, model: "opus", effort: "medium" });
  assert.equal(withEffort.args[withEffort.args.indexOf("--model") + 1], "opus");
  assert.equal(withEffort.args[withEffort.args.indexOf("--effort") + 1], "medium");
  for (const level of ["low", "medium", "high", "xhigh", "max"]) {
    assert.ok(agentCommand("claude", { ...options, effort: level }).args.includes(level));
  }

  assert.ok(!agentCommand("claude", { ...options, model: "opus" }).args.includes("--effort"));
  assert.ok(!agentCommand("claude", { ...options, model: "opus", effort: "" }).args.includes("--effort"));

  const warnings = [];
  const invalid = agentCommand("claude", { ...options, model: "opus", effort: "ultra" }, (m) => warnings.push(m));
  assert.ok(!invalid.args.includes("--effort"));
  assert.ok(!invalid.args.includes("ultra"));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Ungültiger Effort "ultra"/);

  for (const provider of ["gemini", "codex"]) {
    const command = agentCommand(provider, { ...options, model: "x", effort: "medium" }, (m) => warnings.push(m));
    assert.ok(!command.args.includes("--effort"));
    assert.deepEqual(command, agentCommand(provider, { ...options, model: "x" }));
  }
  assert.equal(warnings.length, 1);
});

test("Fehlende oder fehlgeschlagene Codex-Turns zählen auch bei Exit 0 nicht als Erfolg", () => {
  assert.equal(resultCollector("codex").finish(0, 100).is_error, true);
  const collector = resultCollector("codex");
  collector.accept({ type: "turn.completed", usage: { output_tokens: 5 } });
  collector.accept({ type: "turn.failed" });
  assert.equal(collector.finish(0, 100).is_error, true);
  const claude = resultCollector("claude");
  claude.accept({ type: "result", result: "fertig", total_cost_usd: 0.1, num_turns: 3 });
  assert.equal(claude.finish(0, 100).total_cost_usd, 0.1);
  assert.equal(claude.finish(1, 100).is_error, true);
});

test("Redaktion erfasst OpenAI-Schlüssel sowie JSON- und JWT-Anmeldedaten", () => {
  const key = "sk-proj-" + "x".repeat(40);
  const jwt = "eyJhbGciOi.testpayload.testsignature";
  const out = redact(JSON.stringify({ access_token: jwt, refresh_token: "rt-geheim", message: key }));
  assert.doesNotThrow(() => JSON.parse(out));
  assert.ok(!out.includes(key) && !out.includes(jwt) && !out.includes("rt-geheim"));
  assert.ok(!redact("CODEX_API_KEY=geheim OPENAI_API_KEY=anderes").includes("geheim"));
  const envResult = redact(JSON.stringify({ result: "CODEX_API_KEY=geheim", num_turns: 2 }));
  assert.equal(JSON.parse(envResult).num_turns, 2);
  assert.ok(!envResult.includes("geheim"));
});

function runFake(provider, source, env = {}) {
  const work = mkdtempSync(join(tmpdir(), "sf-cli-"));
  writeFileSync(join(work, provider), `#!${process.execPath}\n${source}`, { mode: 0o700 });
  const playbook = join(work, "playbook.md");
  writeFileSync(playbook, options.playbook);
  writeFileSync(join(work, "prompt.md"), options.prompt);
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./run-agent.mjs", import.meta.url)), playbook], {
    cwd: work, encoding: "utf8", env: { PATH: work, HOME: work, FACTORY_WORK: work, AGENT_PROVIDER: provider, MODEL: "", ...env },
  });
  const result = JSON.parse(readFileSync(join(work, "agent.jsonl"), "utf8"));
  return { work, run, result };
}

test("Echter CLI-Unterprozess: stdin, aufgeteilte Ausgabe, Redaktion und Ergebnisformat", () => {
  const fakeKey = "sk-proj-" + "z".repeat(40);
  const r = runFake("codex", `
    const fs = require('node:fs');
    fs.writeFileSync('received.txt', fs.readFileSync(0,'utf8'));
    const line=JSON.stringify({type:'item.completed',item:{type:'agent_message',text:${JSON.stringify(fakeKey)}}})+'\\n';
    process.stdout.write(line.slice(0,60));
    process.stdout.write(line.slice(60));
    process.stdout.write(JSON.stringify({type:'turn.completed',usage:{output_tokens:7}})+'\\n');
    process.stderr.write('refresh_token=rt-geheim\\n');
  `);
  assert.equal(r.run.status, 0, r.run.stderr);
  assert.equal(readFileSync(join(r.work, "received.txt"), "utf8"), options.prompt);
  assert.equal(r.result.provider, "codex");
  assert.equal(r.result.num_turns, 1);
  assert.equal(r.result.total_cost_usd, null);
  for (const file of ["agent.jsonl", "agent.raw.jsonl", "agent.err"]) {
    const text = readFileSync(join(r.work, file), "utf8");
    assert.ok(!text.includes(fakeKey) && !text.includes("rt-geheim"));
  }
});

test("CLI-Protokollfehler und fehlende Ergebnisereignisse scheitern geschlossen", () => {
  const failed = runFake("codex", "console.log(JSON.stringify({type:'turn.failed'}));");
  assert.equal(failed.run.status, 1);
  assert.equal(failed.result.is_error, true);
  const malformed = runFake("codex", "console.log('keine JSON-Ausgabe');");
  assert.equal(malformed.run.status, 1);
  const claude = runFake("claude", "console.log(JSON.stringify({type:'result',result:'fertig',num_turns:2,total_cost_usd:0.3}));");
  assert.equal(claude.run.status, 0);
  assert.equal(claude.result.total_cost_usd, 0.3);
});

test("Gemini erhält Playbook und Auftrag über stdin, läuft headless und ohne Rückfragen", () => {
  const command = agentCommand("gemini", { ...options, model: "gemini-pro" });
  assert.equal(command.executable, "gemini");
  assert.ok(command.input.includes(options.playbook) && command.input.includes(options.prompt));
  assert.ok(!command.args.includes(options.prompt) && !command.args.includes(options.playbook));
  for (const flag of ["-p", "--skip-trust", "--include-directories"]) assert.ok(command.args.includes(flag), flag);
  assert.equal(command.args[command.args.indexOf("--approval-mode") + 1], "yolo");
  assert.equal(command.args[command.args.indexOf("--output-format") + 1], "stream-json");
  assert.equal(command.args[command.args.indexOf("--model") + 1], "gemini-pro");
  assert.ok(!agentCommand("gemini", options).args.includes("--model"));
});

test("Gemini zählt nur mit result-Ereignis status=success als Erfolg", () => {
  assert.equal(resultCollector("gemini").finish(0, 100).is_error, true);
  const ok = resultCollector("gemini");
  ok.accept({ type: "message", role: "assistant", content: "fer", delta: true });
  ok.accept({ type: "message", role: "assistant", content: "tig", delta: true });
  ok.accept({ type: "tool_use", tool_name: "shell" });
  ok.accept({ type: "result", status: "success", stats: { duration_ms: 42, total_tokens: 9 } });
  const r = ok.finish(0, 100);
  assert.equal(r.is_error, false);
  assert.equal(r.result, "fertig");
  assert.equal(r.num_turns, 1);
  assert.equal(r.duration_ms, 42);
  const bad = resultCollector("gemini");
  bad.accept({ type: "result", status: "error" });
  assert.equal(bad.finish(0, 100).is_error, true);
  assert.equal(ok.finish(1, 100).is_error, true);
});

test("Redaktion erfasst Google-API-Schlüssel und OAuth-Zugriffstokens", () => {
  const key = "AIza" + "B".repeat(35);
  const text = redact(`key ${key} token ya29.${"c".repeat(30)} GEMINI_API_KEY=geheim`);
  assert.ok(!text.includes(key) && !text.includes("ya29.c") && !text.includes("geheim"));
});

test("Echter Gemini-Unterprozess: stdin und Ergebnisformat", () => {
  const r = runFake("gemini", `
    const fs = require('node:fs');
    fs.writeFileSync('received.txt', fs.readFileSync(0,'utf8'));
    console.log(JSON.stringify({type:'message',role:'assistant',content:'ok',delta:true}));
    console.log(JSON.stringify({type:'result',status:'success',stats:{duration_ms:5}}));
  `);
  assert.equal(r.run.status, 0, r.run.stderr);
  assert.ok(readFileSync(join(r.work, "received.txt"), "utf8").includes(options.prompt));
  assert.equal(r.result.provider, "gemini");
  assert.equal(r.result.is_error, false);
});

test("Redaktion erfasst Google-Refresh-Tokens, Client-Secrets und escapte JSON-Felder", () => {
  const text = redact(`1//0${"r".repeat(40)} GOCSPX-${"s".repeat(24)} {\\"refresh_token\\":\\"geheim1\\",\\"client_secret\\": \\"geheim2\\"}`);
  for (const secret of ["rrrrrrrrrr", "ssssssssss", "geheim1", "geheim2"]) assert.ok(!text.includes(secret), text);
});

test("Effort-Level wird für Claude und Codex korrekt übergeben und bei Gemini ignoriert", () => {
  const claude = agentCommand("claude", { ...options, model: "opus", effort: "high" });
  assert.equal(claude.args[claude.args.indexOf("--effort") + 1], "high");
  const codex = agentCommand("codex", { ...options, phaseEffort: "max" });
  assert.ok(codex.args.includes('model_reasoning_effort="xhigh"'));
  const gemini = agentCommand("gemini", { ...options, effort: "medium" });
  assert.ok(!gemini.args.includes("--effort"));
});

test("Codex erhält den Phasen-Effort im echten Unterprozess", () => {
  const r = runFake("codex", `
    require('node:fs').writeFileSync('args.json', JSON.stringify(process.argv.slice(2)));
    console.log(JSON.stringify({type:'turn.completed'}));
  `, { EFFORT: "max", PHASE_EFFORT: "max" });
  assert.equal(r.run.status, 0, r.run.stderr);
  assert.ok(JSON.parse(readFileSync(join(r.work, "args.json"), "utf8")).includes('model_reasoning_effort="xhigh"'));
});
