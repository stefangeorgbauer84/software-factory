import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentAuthArgs, availableProviders, explicitProviderFor, isQuotaOrCreditError,
  effortFor, effortWarnings, modelFor, nextAvailableProvider, providerFor, providerOf, providerOrderOf, quotaErrorReason,
} from "./providers.ts";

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

test("Effort je Anbieter: nur gültige Werte und nur für Claude", () => {
  assert.equal(effortFor({}, "claude"), "");
  assert.equal(effortFor({ efforts: { claude: "medium" } }, "claude"), "medium");
  for (const level of ["low", "medium", "high", "xhigh", "max"]) assert.equal(effortFor({ efforts: { claude: level } }, "claude"), level);
  assert.equal(effortFor({ efforts: { claude: "ultra" } }, "claude"), "");
  assert.equal(effortFor({ efforts: { claude: "Medium" } }, "claude"), "");
  assert.equal(effortFor({ efforts: { gemini: "medium", codex: "high" } }, "gemini"), "");
  assert.equal(effortFor({ efforts: { gemini: "medium", codex: "high" } }, "codex"), "");
  assert.equal(effortFor({ efforts: { claude: 3 as any } }, "claude"), "");
});

test("effortWarnings meldet ungültige Werte und nicht unterstützte Anbieter", () => {
  assert.deepEqual(effortWarnings({}), []);
  assert.deepEqual(effortWarnings({ efforts: { claude: "medium" } }), []);
  const warnings = effortWarnings({ efforts: { claude: "ultra", gemini: "medium", codex: "high" } });
  assert.equal(warnings.length, 3);
  assert.match(warnings[0], /efforts\.claude: ungültiger Wert "ultra"/);
  assert.match(warnings[1], /effort wird für gemini nicht unterstützt/);
  assert.match(warnings[2], /effort wird für codex nicht unterstützt/);
  assert.match(effortWarnings({ efforts: { foo: "low" } as any })[0], /unbekannter Anbieter/);
  assert.match(effortWarnings({ efforts: "medium" as any })[0], /muss ein Objekt/);
});

test("availableProviders listet nur angemeldete Anbieter", () => {
  const cfg = { codexAuthDir: "/fehlt", geminiAuthDir: "/fehlt" };
  assert.deepEqual(availableProviders(cfg, { CLAUDE_CODE_OAUTH_TOKEN: "x", GEMINI_API_KEY: "y" }), ["claude", "gemini"]);
});

test("phaseModels und phaseEfforts überschreiben Modell/Effort phasenabhängig und bleiben rückwärtskompatibel", () => {
  const cfg = {
    provider: "claude" as const,
    model: "opus",
    models: { codex: "gpt-5.4" },
    phaseModels: { check: "sonnet", accept: { claude: "sonnet", codex: "gpt-5.4-mini" } },
    phaseEfforts: { check: "medium" as const, build: "high" as const },
  };
  assert.equal(modelFor(cfg, "claude", "check"), "sonnet");
  assert.equal(modelFor(cfg, "claude", "build"), "opus");
  assert.equal(modelFor(cfg, "codex", "accept"), "gpt-5.4-mini");
  assert.equal(modelFor(cfg, "gemini", "accept"), "");
  assert.equal(effortFor(cfg, "claude", "check"), "medium");
  assert.equal(effortFor(cfg, "codex", "build"), "high");
  assert.equal(effortFor(cfg, "claude", "accept"), "");
  assert.throws(() => effortFor({ phaseEfforts: { build: "turbo" as any } }, "claude", "build"), /Effort-Level/);
  const withDefault = { ...cfg, efforts: { claude: "low" } };
  assert.equal(effortFor(withDefault, "claude", "check"), "medium");
  assert.equal(effortFor(withDefault, "claude", "accept"), "low");
});

test("providerOrder validiert Reihenfolge, lehnt Duplikate/Unbekannte/Leere ab und bleibt rückwärtskompatibel", () => {
  assert.deepEqual(providerOrderOf({}), ["claude"]);
  assert.deepEqual(providerOrderOf({ provider: "codex" }), ["codex"]);
  assert.deepEqual(providerOrderOf({ providerOrder: ["gemini", "claude", "codex"] }), ["gemini", "claude", "codex"]);
  assert.equal(providerOf({ providerOrder: ["gemini", "claude", "codex"] }), "gemini");
  assert.equal(providerOf({ provider: "codex", providerOrder: ["gemini", "claude"] }), "gemini");
  assert.equal(modelFor({ providerOrder: ["gemini", "claude", "codex"], models: { gemini: "gemini-4-neon" } }, "gemini"), "gemini-4-neon");
  assert.equal(modelFor({ providerOrder: ["gemini", "claude", "codex"], models: { gemini: "gemini-4-neon" } }, "claude"), "opus");
  assert.equal(modelFor({ providerOrder: ["gemini", "claude", "codex"], models: { gemini: "gemini-4-neon" } }, "codex"), "");

  assert.throws(() => providerOrderOf({ providerOrder: [] }), /nicht-leere/);
  assert.throws(() => providerOrderOf({ providerOrder: "gemini" as any }), /nicht-leere/);
  assert.throws(() => providerOrderOf({ providerOrder: ["gemini", "claude", "gemini"] }), /Doppelter/);
  assert.throws(() => providerOrderOf({ providerOrder: ["gemini", "unbekannt" as any] }), /Unbekannter/);
  assert.throws(() => providerOrderOf({ provider: "unbekannt" as any, providerOrder: ["gemini"] }), /Unbekannter/);
});

test("explicitProviderFor unterscheidet explizite Labels vom Standard", () => {
  const issue = (...names: string[]) => ({ labels: names.map((name) => ({ name })) });
  assert.equal(explicitProviderFor(issue("factory")), null);
  assert.equal(explicitProviderFor(issue("factory", "agent:gemini")), "gemini");
  assert.throws(() => explicitProviderFor(issue("agent:claude", "agent:codex")), /mehrere Agent-Labels/);
});

test("nextAvailableProvider überspringt nicht angemeldete und bereits versuchte Anbieter", () => {
  const cfg = { providerOrder: ["gemini", "claude", "codex"] as const, codexAuthDir: "/fehlt", geminiAuthDir: "/fehlt" };
  assert.equal(nextAvailableProvider(cfg, [], { CLAUDE_CODE_OAUTH_TOKEN: "c", CODEX_API_KEY: "x" }), "claude");
  assert.equal(nextAvailableProvider(cfg, ["claude"], { CLAUDE_CODE_OAUTH_TOKEN: "c", CODEX_API_KEY: "x" }), "codex");
  assert.equal(nextAvailableProvider(cfg, ["claude", "codex"], { CLAUDE_CODE_OAUTH_TOKEN: "c", CODEX_API_KEY: "x" }), null);
  assert.equal(nextAvailableProvider(cfg, [], {}), null);
});

test("isQuotaOrCreditError erkennt Quota-, Credit-, Rate-Limit- und Auth-Fehler ohne Fehlalarme", () => {
  const positives = [
    "You're out of credits. Please add credits to continue.",
    "Quota exceeded for quota metric 'generativelanguage.googleapis.com/generate_content_free_tier_requests' and limit: 0",
    "free_tier_requests exhausted",
    "Metric limit: 0 for current tier",
    "ApiError: Status: 429",
    "HTTP 429 Too Many Requests",
    '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}',
    "Error: insufficient_quota - You exceeded your current quota",
    "Your credit balance is too low to access the Anthropic API.",
    "rate_limit_error: Rate limit reached for model",
    "You've hit your usage limit. Resets at 14:00.",
    "This client is no longer supported. Please update.",
    "Error: invalid_api_key",
    "OAuth error: token has been expired or revoked",
  ];
  for (const sample of positives) {
    assert.equal(isQuotaOrCreditError(sample), true, `erwartet positiv: ${sample}`);
    assert.ok(quotaErrorReason(sample), `erwartet Grund: ${sample}`);
  }

  const negatives = [
    "",
    "src/app.ts:429:12 - error TS2322: Type 'string' is not assignable to type 'number'",
    "429 passed (3.1s)\n1 failed: AssertionError: expected 429 to equal 200",
    "TypeError: Cannot read properties of undefined (reading 'map')",
    "Module not found: Can't resolve './Button'\nnpm ERR! code ELIFECYCLE",
    "FAIL src/rate-limit.test.ts: expected status 200",
    "Zeitlimit von 90 Minuten überschritten.",
    "Die Pflicht-Checks wurden nicht ausgeführt oder sind nicht grün (`factory-verify`).",
  ];
  for (const sample of negatives) {
    assert.equal(isQuotaOrCreditError(sample), false, `erwartet negativ: ${sample}`);
  }
});
