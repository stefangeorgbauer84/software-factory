import { lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export const PROVIDERS = ["claude", "codex", "gemini"] as const;
export type Provider = (typeof PROVIDERS)[number];
type ProviderConfig = {
  provider?: Provider; model?: string; models?: Partial<Record<Provider, string>>;
  codexAuthDir?: string; geminiAuthDir?: string;
};
const LABEL = "agent:";
export const GEMINI_AUTH_MOUNT = "/factory/gemini-auth";

function isProvider(value: unknown): value is Provider {
  return PROVIDERS.includes(value as Provider);
}

/** Standard-Anbieter aus der Konfiguration (ohne Angabe: Claude). */
export function providerOf(cfg: ProviderConfig): Provider {
  const provider = cfg.provider ?? "claude";
  if (!isProvider(provider)) throw new Error("Unbekannter Agent-Provider");
  return provider;
}

/** Anbieter für ein Issue: Label `agent:<name>` gewinnt, sonst der Standard. Unbekannte Labels zählen nicht,
 * mehrere verschiedene gültige Labels sind ein Fehler (die Reihenfolge auf GitHub ist nicht steuerbar). */
export function providerFor(cfg: ProviderConfig, issue: { labels: { name: string }[] }): Provider {
  const chosen = new Set<Provider>();
  for (const { name } of issue.labels) {
    const value = name.toLowerCase().startsWith(LABEL) ? name.slice(LABEL.length).trim().toLowerCase() : "";
    if (isProvider(value)) chosen.add(value);
  }
  if (chosen.size > 1) throw new Error(`mehrere Agent-Labels gesetzt (${[...chosen].map((p) => LABEL + p).join(", ")}), bitte nur eines`);
  return chosen.size ? [...chosen][0] : providerOf(cfg);
}

/** Modell je Anbieter: `models.<provider>`, sonst `model` für den Standard-Anbieter, sonst die CLI-Vorgabe. */
export function modelFor(cfg: ProviderConfig, provider: Provider): string {
  if (cfg.models?.[provider] !== undefined) return cfg.models[provider]!;
  if (provider === providerOf(cfg) && cfg.model !== undefined) return cfg.model;
  return provider === "claude" ? "opus" : "";
}

/** Auth-Verzeichnis prüfen: echtes Verzeichnis 700 mit nicht leerer Datei 600, keine Symlinks. */
function authMount(dir: string, file: string, target: string, label: string, setting: string, readonly = false): string[] {
  if (!isAbsolute(dir) || dir.includes(",")) throw new Error(`${setting} muss ein absoluter Pfad ohne Komma sein`);
  try {
    const directory = lstatSync(dir);
    const auth = lstatSync(join(dir, file));
    if (!directory.isDirectory() || !auth.isFile() || auth.size === 0 || (directory.mode & 0o077) || (auth.mode & 0o077)) {
      throw new Error("unsichere Auth-Datei");
    }
  } catch {
    throw new Error(`${label}-Anmeldung fehlt oder hat unsichere Dateirechte (Verzeichnis 700, ${file} 600 erforderlich)`);
  }
  return ["--mount", `type=bind,source=${dir},target=${target}${readonly ? ",readonly" : ""}`];
}

/** Nur die Zugangsdaten des gewählten Anbieters an dessen Container geben. */
export function agentAuthArgs(cfg: ProviderConfig, env: NodeJS.ProcessEnv = process.env, provider: Provider = providerOf(cfg)): string[] {
  if (provider === "claude") {
    if (env.CLAUDE_CODE_OAUTH_TOKEN) return ["-e", "CLAUDE_CODE_OAUTH_TOKEN"];
    if (env.ANTHROPIC_API_KEY) return ["-e", "ANTHROPIC_API_KEY"];
    throw new Error("Claude-Anmeldung fehlt");
  }
  if (provider === "codex") {
    if (env.CODEX_API_KEY) return ["-e", "CODEX_API_KEY"];
    return authMount(cfg.codexAuthDir ?? "/etc/software-factory/codex", "auth.json", "/home/pwuser/.codex", "Codex", "codexAuthDir");
  }
  if (env.GEMINI_API_KEY) return ["-e", "GEMINI_API_KEY"];
  // Nur lesend und nicht als ~/.gemini: sonst könnte ein Job Einstellungen oder Erweiterungen für spätere Jobs hinterlegen.
  // run-agent.mjs kopiert ausschließlich oauth_creds.json in ein frisches ~/.gemini.
  return authMount(cfg.geminiAuthDir ?? "/etc/software-factory/gemini", "oauth_creds.json", GEMINI_AUTH_MOUNT, "Gemini", "geminiAuthDir", true);
}

/** Welche Anbieter auf diesem Server angemeldet sind. */
export function availableProviders(cfg: ProviderConfig, env: NodeJS.ProcessEnv = process.env): Provider[] {
  return PROVIDERS.filter((p) => { try { agentAuthArgs(cfg, env, p); return true; } catch { return false; } });
}
