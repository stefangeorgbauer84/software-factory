import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentAuthArgs, providerOf } from "./providers.ts";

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
