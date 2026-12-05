import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentAuthArgs, availableProviders, modelFor, providerFor, providerOf } from "./providers.ts";

test("Providerwahl ist rückwärtskompatibel und lehnt unbekannte Anbieter ab", () => {
  assert.equal(providerOf({}), "claude");
  assert.equal(providerOf({ provider: "codex" }), "codex");
  assert.throws(() => providerOf({ provider: "falsch" as any }), /Unbekannter/);
});

test("Container bekommen ausschließlich die gewählte Anmeldung, ohne Werte im argv", () => {
  const env = { CLAUDE_CODE_OAUTH_TOKEN: "claude-geheim", ANTHROPIC_API_KEY: "api-geheim", CODEX_API_KEY: "codex-geheim" };
  assert.deepEqual(agentAuthArgs({}, env), ["-e", "CLAUDE_CODE_OAUTH_TOKEN"]);
  assert.deepEqual(agentAuthArgs({ provider: "codex" }, env), ["-e", "CODEX_API_KEY"]);
  assert.throws(() => agentAuthArgs({}, {}), /Claude-Anmeldung fehlt/);
  assert.throws(() => agentAuthArgs({ provider: "codex", codexAuthDir: "/fehlt" }, {}), /Codex-Anmeldung fehlt/);
});

test("Codex-Auth-Mount verlangt geschützte normale Dateien und folgt keinen Symlinks", () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-auth-"));
  chmodSync(dir, 0o700);
  const auth = join(dir, "auth.json");
  writeFileSync(auth, '{"test":true}', { mode: 0o600 });
  const cfg = { provider: "codex" as const, codexAuthDir: dir };
  assert.deepEqual(agentAuthArgs(cfg, {}), ["--mount", `type=bind,source=${dir},target=/home/pwuser/.codex`]);
  chmodSync(auth, 0o644);
  assert.throws(() => agentAuthArgs(cfg, {}), /Dateirechte/);
  chmodSync(auth, 0o600);
  chmodSync(dir, 0o755);
  assert.throws(() => agentAuthArgs(cfg, {}), /Dateirechte/);
  chmodSync(dir, 0o700);
  const link = join(dir, "link");
  symlinkSync(dir, link);
  assert.throws(() => agentAuthArgs({ ...cfg, codexAuthDir: link }, {}), /Dateirechte/);
  assert.throws(() => agentAuthArgs({ ...cfg, codexAuthDir: "relativ" }, {}), /absoluter/);
});

test("Gemini ist ein gültiger Anbieter mit eigener Anmeldung", () => {
  assert.equal(providerOf({ provider: "gemini" }), "gemini");
  assert.deepEqual(agentAuthArgs({}, { GEMINI_API_KEY: "g" }, "gemini"), ["-e", "GEMINI_API_KEY"]);
  assert.throws(() => agentAuthArgs({ geminiAuthDir: "/fehlt" }, {}, "gemini"), /Gemini-Anmeldung fehlt/);
  const dir = mkdtempSync(join(tmpdir(), "sf-gem-"));
  chmodSync(dir, 0o700);
  writeFileSync(join(dir, "oauth_creds.json"), "{}", { mode: 0o600 });
  assert.deepEqual(agentAuthArgs({ geminiAuthDir: dir }, {}, "gemini"), ["--mount", `type=bind,source=${dir},target=/factory/gemini-auth,readonly`]);
});

test("Label agent:<name> wählt den Anbieter pro Issue, sonst gilt der Standard", () => {
  const issue = (...names: string[]) => ({ labels: names.map((name) => ({ name })) });
  assert.equal(providerFor({ provider: "codex" }, issue("factory")), "codex");
  assert.equal(providerFor({ provider: "codex" }, issue("factory", "agent:claude")), "claude");
  assert.equal(providerFor({}, issue("Agent:Gemini")), "gemini");
  assert.equal(providerFor({ provider: "codex" }, issue("agent:falsch")), "codex");
  assert.equal(providerFor({}, issue("agent:codex", "Agent:Codex")), "codex");
  assert.throws(() => providerFor({}, issue("agent:claude", "agent:gemini")), /mehrere Agent-Labels/);
});

test("Modell je Anbieter: models schlägt model, model gilt nur für den Standard", () => {
  assert.equal(modelFor({ provider: "codex", model: "" }, "claude"), "opus");
  assert.equal(modelFor({ provider: "codex", model: "gpt-x" }, "codex"), "gpt-x");
  assert.equal(modelFor({ provider: "codex", model: "gpt-x" }, "gemini"), "");
  assert.equal(modelFor({ provider: "codex", models: { gemini: "gemini-pro" } }, "gemini"), "gemini-pro");
});

test("availableProviders listet nur angemeldete Anbieter", () => {
  const cfg = { codexAuthDir: "/fehlt", geminiAuthDir: "/fehlt" };
  assert.deepEqual(availableProviders(cfg, { CLAUDE_CODE_OAUTH_TOKEN: "x", GEMINI_API_KEY: "y" }), ["claude", "gemini"]);
});
