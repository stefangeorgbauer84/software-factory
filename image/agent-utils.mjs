/** Wird auch vor öffentlichen GitHub-Meldungen verwendet. */
export function redact(text) {
  return text
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, "[Zugangsdaten entfernt]")
    .replace(/\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}/g, "[Zugangsdaten entfernt]")
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[Zugangsdaten entfernt]")
    .replace(/\bAIza[0-9A-Za-z_-]{35}\b/g, "[Zugangsdaten entfernt]")
    .replace(/\bya29\.[0-9A-Za-z_-]{20,}/g, "[Zugangsdaten entfernt]")
    .replace(/\b1\/\/0[0-9A-Za-z_-]{20,}/g, "[Zugangsdaten entfernt]")
    .replace(/\bGOCSPX-[0-9A-Za-z_-]{20,}/g, "[Zugangsdaten entfernt]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[Zugangsdaten entfernt]")
    .replace(/((?:CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY|GH_TOKEN|GITHUB_TOKEN|CODEX_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY)=["']?)[^\s"',}]+/g, "$1[entfernt]")
    .replace(/(\\?["']?(?:access_token|refresh_token|id_token|client_secret)\\?["']?\s*[:=]\s*\\?["']?)[^\s"'\\,}]+/gi, "$1[entfernt]");
}

/** Erlaubte Stufen für `claude --effort`. */
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

export function agentCommand(provider, { prompt, playbook, playbookPath, workflowDir, model, effort, phaseEffort }, warn = console.error) {
  const cleanEffort = typeof phaseEffort === "string" ? phaseEffort.trim().toLowerCase() : "";
  if (provider === "claude") {
    // Der Runner gibt nur gültige Werte weiter; hier zusätzlich defensiv prüfen.
    const validEffort = effort && EFFORTS.includes(effort) ? effort : "";
    if (effort && !validEffort) warn(`Ungültiger Effort ${JSON.stringify(effort)} wird ignoriert (erlaubt: ${EFFORTS.join(", ")})`);
    return { executable: "claude", args: ["-p", prompt,
      "--append-system-prompt-file", playbookPath, "--add-dir", workflowDir,
      ...(model ? ["--model", model] : []),
      ...(validEffort ? ["--effort", validEffort] : []),
      "--dangerously-skip-permissions", "--output-format", "stream-json", "--verbose"], input: null };
  }
  if (provider === "gemini") {
    // Gemini CLI kennt kein angehängtes Systemprompt (GEMINI_SYSTEM_MD ersetzt das eingebaute komplett).
    // Playbook und Auftrag kommen daher über stdin; -p erzwingt den nicht interaktiven Modus und wird angehängt.
    return { executable: "gemini", args: ["--skip-trust", "--approval-mode", "yolo", "--output-format", "stream-json",
      "--include-directories", workflowDir, ...(model ? ["--model", model] : []),
      "-p", "Arbeite den obigen Auftrag nach den Factory-Regeln vollständig ab."],
      input: `# Factory-Regeln\n\n${playbook}\n\n# Auftrag\n\n${prompt}\n` };
  }
  if (provider !== "codex") throw new Error("Unbekannter Agent-Provider");
  const codexEffort = cleanEffort === "max" ? "xhigh" : cleanEffort;
  return { executable: "codex", args: ["exec", "--ignore-user-config", "--ignore-rules", "--ephemeral",
    // Der äußere Docker-Container ist die Sandbox; keine Freigaben an einem unbeaufsichtigten TTY.
    "--dangerously-bypass-approvals-and-sandbox",
    "-c", `developer_instructions=${JSON.stringify(playbook)}`,
    ...(codexEffort ? ["-c", `model_reasoning_effort=${JSON.stringify(codexEffort)}`] : []),
    "--add-dir", workflowDir, "--json", ...(model ? ["--model", model] : []), "-"], input: prompt };
}

export function resultCollector(provider) {
  let claudeResult;
  let completed = 0;
  let failed = false;
  let message = "";
  let usage;
  let geminiResult;
  return {
    accept(event) {
      if (provider === "claude" && event.type === "result") claudeResult = event;
      if (provider === "gemini") {
        if (event.type === "result") geminiResult = event;
        if (event.type === "message" && event.role === "assistant") message = event.delta ? message + (event.content ?? "") : (event.content ?? "");
        if (event.type === "tool_use") completed++;
      }
      if (provider === "codex") {
        if (event.type === "turn.completed") { completed++; usage = event.usage; }
        if (event.type === "turn.failed" || event.type === "error") failed = true;
        if (event.type === "item.completed" && event.item?.type === "agent_message") message = event.item.text ?? "";
      }
    },
    finish(exitCode, duration) {
      if (provider === "claude") return { ...claudeResult, type: "result", provider,
        is_error: exitCode !== 0 || !claudeResult || !!claudeResult.is_error,
        duration_ms: claudeResult?.duration_ms ?? duration };
      if (provider === "gemini") return { type: "result", provider,
        is_error: exitCode !== 0 || !geminiResult || geminiResult.status !== "success",
        result: message, duration_ms: geminiResult?.stats?.duration_ms ?? duration, num_turns: completed,
        total_cost_usd: null, usage: geminiResult?.stats };
      return { type: "result", provider, is_error: exitCode !== 0 || failed || completed === 0,
        result: message, duration_ms: duration, num_turns: completed, total_cost_usd: null, usage };
    },
  };
}
