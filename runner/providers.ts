import { lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export type Provider = "claude" | "codex";
type ProviderConfig = { provider?: Provider; codexAuthDir?: string };

export function providerOf(cfg: ProviderConfig): Provider {
  const provider = cfg.provider ?? "claude";
  if (provider !== "claude" && provider !== "codex") throw new Error("Unbekannter Agent-Provider");
  return provider;
}

/** Nur die Zugangsdaten des gewählten Anbieters an dessen Container geben. */
export function agentAuthArgs(cfg: ProviderConfig, env: NodeJS.ProcessEnv = process.env): string[] {
  if (providerOf(cfg) === "claude") {
    if (env.CLAUDE_CODE_OAUTH_TOKEN) return ["-e", "CLAUDE_CODE_OAUTH_TOKEN"];
    if (env.ANTHROPIC_API_KEY) return ["-e", "ANTHROPIC_API_KEY"];
    throw new Error("Claude-Anmeldung fehlt");
  }
  if (env.CODEX_API_KEY) return ["-e", "CODEX_API_KEY"];
  const dir = cfg.codexAuthDir ?? "/etc/software-factory/codex";
  if (!isAbsolute(dir) || dir.includes(",")) throw new Error("codexAuthDir muss ein absoluter Pfad ohne Komma sein");
  try {
    const directory = lstatSync(dir);
    const auth = lstatSync(join(dir, "auth.json"));
    if (!directory.isDirectory() || !auth.isFile() || auth.size === 0 || (directory.mode & 0o077) || (auth.mode & 0o077)) {
      throw new Error("unsichere Auth-Datei");
    }
  } catch {
    throw new Error("Codex-Anmeldung fehlt oder hat unsichere Dateirechte (Verzeichnis 700, auth.json 600 erforderlich)");
  }
  return ["--mount", `type=bind,source=${dir},target=/home/pwuser/.codex`];
}
