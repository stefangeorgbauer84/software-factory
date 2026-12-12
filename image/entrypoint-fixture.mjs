// Testhilfe: führt image/entrypoint.sh gegen temporäre Git-Repos aus, mit falschem `gh` und Dummy-Agenten.
// Braucht kein GitHub, kein Docker, keine Tokens und keinen Agenten-Account.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ENTRYPOINT = join(dirname(fileURLToPath(import.meta.url)), "entrypoint.sh");

const FAKE_GH = `#!/usr/bin/env bash
case "$1 $2" in
  "auth setup-git") exit 0 ;;
  "api user") if [[ "$*" == *login* ]]; then echo tester; else echo 1; fi ;;
  "repo view") echo "$FAKE_DEFAULT_BRANCH" ;;
  "repo clone") git clone --quiet "$FAKE_ORIGIN" "$4" ;;
  *) echo "fake gh: $*" >&2; exit 1 ;;
esac
`;

// git-Hülle: reicht alles an das echte git durch; nur `git ls-remote` lässt sich für Tests mit
// FAKE_LS_REMOTE_EXIT=<code> scheitern lassen (z. B. 128 = Netz-/Anmeldefehler nach erfolgreichem Fetch).
const fakeGit = (realGit) => `#!/usr/bin/env bash
if [ "$1" = ls-remote ] && [ -n "\${FAKE_LS_REMOTE_EXIT:-}" ]; then
  echo "fatal: unable to access 'origin': simulierter Fehler" >&2
  exit "$FAKE_LS_REMOTE_EXIT"
fi
exec ${JSON.stringify(realGit)} "$@"
`;

// Dummy-Agent: hält fest, dass er erreicht wurde und auf welchem Stand.
const FAKE_AGENT = `import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const git = (...a) => execFileSync("git", a, { encoding: "utf8" }).trim();
writeFileSync(join(process.env.FACTORY_WORK, "agent-reached.json"), JSON.stringify({
  branch: git("rev-parse", "--abbrev-ref", "HEAD"), head: git("rev-parse", "HEAD"), run: process.env.FACTORY_RUN_ID ?? null,
}));
`;

export function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Legt Origin (bare, mit main), Job-Ordner, falsches gh und Dummy-Agenten an. */
export function makeJob({ work } = {}) {
  const root = mkdtempSync(join(tmpdir(), "sf-ep-"));
  const home = join(root, "home");
  const bin = join(root, "bin");
  const factoryDir = join(root, "factory");
  const origin = join(root, "origin.git");
  work = work ?? join(root, "work");
  for (const d of [home, bin, factoryDir, work]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "gh"), FAKE_GH);
  chmodSync(join(bin, "gh"), 0o755);
  const realGit = execFileSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(join(bin, "git"), fakeGit(realGit));
  chmodSync(join(bin, "git"), 0o755);
  writeFileSync(join(factoryDir, "run-agent.mjs"), FAKE_AGENT);
  writeFileSync(join(factoryDir, "playbook.md"), "Playbook");
  writeFileSync(join(work, "prompt.md"), "Auftrag");

  const env = {
    PATH: `${bin}:${process.env.PATH}`, HOME: home, GIT_CONFIG_NOSYSTEM: "1",
    REPO: "a/b", ISSUE: "30", BRANCH: "factory/30", PHASE: "build", AGENT_PROVIDER: "claude", MODEL: "opus",
    FACTORY_WORK: work, FACTORY_DIR: factoryDir, FACTORY_RUN_ID: "run-neu",
    FAKE_ORIGIN: origin, FAKE_DEFAULT_BRANCH: "main",
  };
  const gitEnv = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };

  // Origin mit einem Commit auf main
  const seed = join(root, "seed");
  execFileSync("git", ["init", "-q", "-b", "main", seed], { env: gitEnv });
  writeFileSync(join(seed, "README.md"), "basis\n");
  execFileSync("git", ["add", "."], { cwd: seed, env: gitEnv });
  execFileSync("git", ["commit", "-qm", "basis"], { cwd: seed, env: gitEnv });
  execFileSync("git", ["clone", "-q", "--bare", seed, origin], { env: gitEnv });

  const repo = join(work, "repo");
  const g = (...args) => execFileSync("git", args, { cwd: repo, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  return {
    root, work, repo, origin, env, g,
    /** Klont den Origin in den Job-Ordner, wie es ein früherer Lauf getan hätte. */
    clone() { execFileSync("git", ["clone", "-q", origin, repo], { env: gitEnv }); },
    /** Commit direkt im Origin (z. B. neuer main-Stand oder gepushter Job-Branch). */
    pushFrom(branch, file, content) {
      const tmp = mkdtempSync(join(root, "push-"));
      execFileSync("git", ["clone", "-q", origin, tmp], { env: gitEnv });
      const exists = spawnSync("git", ["rev-parse", "--verify", "-q", `origin/${branch}`], { cwd: tmp }).status === 0;
      execFileSync("git", ["checkout", "-q", "-B", branch, exists ? `origin/${branch}` : "origin/main"], { cwd: tmp, env: gitEnv });
      writeFileSync(join(tmp, file), content);
      execFileSync("git", ["add", "."], { cwd: tmp, env: gitEnv });
      execFileSync("git", ["commit", "-qm", `${file} auf ${branch}`], { cwd: tmp, env: gitEnv });
      execFileSync("git", ["push", "-q", "origin", branch], { cwd: tmp, env: gitEnv });
      return execFileSync("git", ["rev-parse", "HEAD"], { cwd: tmp, encoding: "utf8" }).trim();
    },
    run(extraEnv = {}) {
      const r = spawnSync("bash", [ENTRYPOINT], { cwd: root, env: { ...env, ...extraEnv }, encoding: "utf8", timeout: 60_000 });
      const reachedFile = join(work, "agent-reached.json");
      return {
        code: r.status, stdout: r.stdout, stderr: r.stderr,
        reached: existsSync(reachedFile) ? JSON.parse(readFileSync(reachedFile, "utf8")) : null,
        state: existsSync(join(work, "entrypoint.json")) ? JSON.parse(readFileSync(join(work, "entrypoint.json"), "utf8")) : null,
        errLog: existsSync(join(work, "entrypoint.err")) ? readFileSync(join(work, "entrypoint.err"), "utf8") : "",
      };
    },
  };
}
