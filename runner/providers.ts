import { lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export const PROVIDERS = ["claude", "codex", "gemini"] as const;
export type Provider = (typeof PROVIDERS)[number];
export const PHASES = ["check", "build", "accept"] as const;
export type Phase = (typeof PHASES)[number];
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];
export type PhaseModelOverride = string | Partial<Record<Provider, string>>;
type ProviderConfig = {
  phaseModels?: Partial<Record<Phase, PhaseModelOverride>>;
  phaseEfforts?: Partial<Record<Phase, Effort>>;
  provider?: Provider;
  providerOrder?: readonly Provider[];
  model?: string;
  models?: Partial<Record<Provider, string>>;
  efforts?: Partial<Record<Provider, string>>;
  codexAuthDir?: string;
  geminiAuthDir?: string;
};
const LABEL = "agent:";
export const GEMINI_AUTH_MOUNT = "/factory/gemini-auth";

const QUOTA_ERROR_PATTERNS: Array<{ reason: string; pattern: RegExp }> = [
  { reason: "out of credits", pattern: /\bout of credits\b/i },
  { reason: "credit balance", pattern: /\bcredit balance\b/i },
  { reason: "insufficient quota", pattern: /insufficient[_ ]?(?:quota|credits|balance)/i },
  { reason: "quota exceeded", pattern: /quota[_ ]?exceeded|\bexceeded\s+(?:your\s+)?(?:current\s+)?quota\b|\bterminalquotaerror\b/i },
  { reason: "free tier quota exhausted", pattern: /free_tier_requests|\blimit\s*:\s*0\b/i },
  { reason: "resource exhausted", pattern: /resource[_ ]exhausted|\bexhausted your capacity\b/i },
  { reason: "rate limit", pattern: /(?:\brate(?:[\s_]limit|[- ]limited|-limit(?![./\w]))|_rate_limit|\btoo many requests\b)/i },
  { reason: "usage limit", pattern: /\busage[_ -]?limit\b|\b(?:hit|reached)\s+(?:your|the)\s+(?:usage\s+|rate\s+|spending\s+|daily\s+|weekly\s+|monthly\s+)?limit\b/i },
  { reason: "billing limit", pattern: /\bbilling[_ ]?(?:hard[_ ]?)?limit\b/i },
  { reason: "http 429", pattern: /(?:["']?(?:status|statusCode|status_code|code)["']?\s*[:=]\s*429\b|(?:http(?:\/[\d.]+)?|status(?:\s+code)?|error|returned|received|failed with)\s*[:=]?\s*429\b|\b429\s+(?:too many requests|resource[_ ]exhausted|quota|rate|error)\b)/i },
  { reason: "client no longer supported", pattern: /\bclient is no longer supported\b/i },
  { reason: "provider auth unavailable", pattern: /invalid_api_key|api_key_invalid|\bapi key not valid\b|authentication_error|invalid_grant|\btoken has been expired or revoked\b|\bfailed to refresh (?:access )?token\b/i },
];

function isProvider(value: unknown): value is Provider {
  return typeof value === "string" && PROVIDERS.includes(value as Provider);
}

/** Validierte Fallback-Reihenfolge der Anbieter. Ohne `providerOrder` gilt `[provider ?? "claude"]`. */
export function providerOrderOf(cfg: ProviderConfig): Provider[] {
  if (cfg.provider !== undefined && !isProvider(cfg.provider)) {
    throw new Error("Unbekannter Agent-Provider");
  }
  if (cfg.providerOrder !== undefined) {
    if (!Array.isArray(cfg.providerOrder) || cfg.providerOrder.length === 0) {
      throw new Error("providerOrder muss eine nicht-leere Liste gültiger Anbieter sein");
    }
    const seen = new Set<Provider>();
    for (const entry of cfg.providerOrder) {
      if (!isProvider(entry)) throw new Error(`Unbekannter Agent-Provider in providerOrder: ${String(entry)}`);
      if (seen.has(entry)) throw new Error(`Doppelter Agent-Provider in providerOrder: ${entry}`);
      seen.add(entry);
    }
    return [...cfg.providerOrder];
  }
  return [cfg.provider ?? "claude"];
}

/** Standard-Anbieter aus der Konfiguration (`providerOrder[0]`, sonst `provider`, sonst Claude). */
export function providerOf(cfg: ProviderConfig): Provider {
  return providerOrderOf(cfg)[0];
}

/** Explizites Label `agent:<name>` am Issue, oder null wenn keines gesetzt ist.
 * Unbekannte Labels zählen nicht, mehrere verschiedene gültige Labels sind ein Fehler. */
export function explicitProviderFor(issue: { labels: { name: string }[] }): Provider | null {
  const chosen = new Set<Provider>();
  for (const { name } of issue.labels) {
    const value = name.toLowerCase().startsWith(LABEL) ? name.slice(LABEL.length).trim().toLowerCase() : "";
    if (isProvider(value)) chosen.add(value);
  }
  if (chosen.size > 1) throw new Error(`mehrere Agent-Labels gesetzt (${[...chosen].map((p) => LABEL + p).join(", ")}), bitte nur eines`);
  return chosen.size ? [...chosen][0] : null;
}

/** Anbieter für ein Issue: Label `agent:<name>` gewinnt, sonst der Standard. */
export function providerFor(cfg: ProviderConfig, issue: { labels: { name: string }[] }): Provider {
  return explicitProviderFor(issue) ?? providerOf(cfg);
}

/** Modell je Anbieter & optionaler Phase: `phaseModels[phase]` (String oder je Anbieter) schlägt `models.<provider>`,
 * sonst `model` für den Standard-Anbieter, sonst die CLI-Vorgabe. */
export function modelFor(cfg: ProviderConfig, provider: Provider, phase?: Phase): string {
  const phaseOverride = phase ? cfg.phaseModels?.[phase] : undefined;
  if (typeof phaseOverride === "string") return phaseOverride;
  if (phaseOverride && typeof phaseOverride === "object" && phaseOverride[provider] !== undefined) {
    return phaseOverride[provider]!;
  }
  if (cfg.models?.[provider] !== undefined) return cfg.models[provider]!;
  if (provider === providerOf(cfg) && cfg.model !== undefined) return cfg.model;
  return provider === "claude" ? "opus" : "";
}

/** Anbieter, deren CLI `--effort` kennt. */
const EFFORT_PROVIDERS: readonly Provider[] = ["claude"];

/** Phase überschreibt Anbieter-Effort; ohne Eintrag gilt `efforts.<provider>`. */
export function effortFor(cfg: ProviderConfig, provider: Provider, phase?: Phase): string {
  const raw = phase ? cfg.phaseEfforts?.[phase] : undefined;
  if (raw) {
    if (!EFFORTS.includes(raw)) throw new Error(`Unbekanntes Effort-Level: ${String(raw)}`);
    return raw;
  }
  const value = cfg.efforts?.[provider];
  if (!EFFORT_PROVIDERS.includes(provider) || typeof value !== "string") return "";
  return (EFFORTS as readonly string[]).includes(value) ? value : "";
}

/** Hinweise zu `efforts`: ungültige Werte und Anbieter ohne Effort-Unterstützung. */
export function effortWarnings(cfg: ProviderConfig): string[] {
  const efforts = cfg.efforts;
  if (efforts === undefined) return [];
  if (typeof efforts !== "object" || efforts === null || Array.isArray(efforts)) return ["efforts muss ein Objekt sein und wird ignoriert"];
  const warnings: string[] = [];
  for (const [key, value] of Object.entries(efforts)) {
    if (value === undefined || value === "") continue;
    if (!isProvider(key)) warnings.push(`efforts.${key}: unbekannter Anbieter, wird ignoriert`);
    else if (!EFFORT_PROVIDERS.includes(key)) warnings.push(`effort wird für ${key} nicht unterstützt, efforts.${key} wird ignoriert`);
    else if (typeof value !== "string" || !(EFFORTS as readonly string[]).includes(value)) {
      warnings.push(`efforts.${key}: ungültiger Wert ${JSON.stringify(value)} wird ignoriert (erlaubt: ${EFFORTS.join(", ")})`);
    }
  }
  return warnings;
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

/** Erster angemeldeter Anbieter aus `providerOrder`, der noch nicht in `tried` steht. */
export function nextAvailableProvider(
  cfg: ProviderConfig,
  tried: Iterable<Provider> = [],
  env: NodeJS.ProcessEnv = process.env,
): Provider | null {
  const order = providerOrderOf(cfg);
  const seen = new Set<Provider>(tried);
  const available = new Set(availableProviders(cfg, env));
  for (const provider of order) {
    if (!seen.has(provider) && available.has(provider)) return provider;
  }
  return null;
}

/** Liefert den erkannten Grund bei Provider-Kontingent-/Credit-/Auth-Fehlern, sonst null. */
export function quotaErrorReason(text: string): string | null {
  if (!text) return null;
  for (const { reason, pattern } of QUOTA_ERROR_PATTERNS) {
    if (pattern.test(text)) return reason;
  }
  return null;
}

/** Erkennt Provider-Erschöpfung (Quota, Credits, Rate-Limit, Auth-/Client-Fehler). */
export function isQuotaOrCreditError(text: string): boolean {
  return quotaErrorReason(text) !== null;
}
