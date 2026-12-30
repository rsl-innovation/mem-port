// Shared by run.mjs and judge.mjs: where the benchmark works, and how it starts a clean Claude Code session.
import { spawn } from "node:child_process";
import { readFileSync, existsSync, appendFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO = path.dirname(HERE);
// Neutral on purpose: the path is visible to both arms, so it must not name mem-port or the user.
export const WORK = "/private/tmp/adk-bench";
export const MODEL = "claude-sonnet-5-6";
export const EFFORT = "medium";

/** The environment without anything that would tie a child to the calling session or the real library. */
export function cleanEnv(extra = {}) {
  const keep = new Set(["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"]);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => keep.has(name) || !/^(CLAUDE|ANTHROPIC|MEM_PORT|MCP)/.test(name)),
  );
  // Without this `claude -p` starts before MCP servers connect; an interactive user's are connected by then.
  return { ...env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", MCP_CONNECTION_NONBLOCKING: "0", ...extra };
}

/** Run `claude -p` and return every stream-json event it printed. */
export function claude(prompt, { cwd, args = [], timeoutMs = 15 * 60_000 }) {
  const argv = [
    "-p",
    "--model", MODEL,
    "--effort", EFFORT,
    "--output-format", "stream-json",
    "--verbose",
    "--strict-mcp-config",
    "--setting-sources", "project",
    "--disable-slash-commands",
    "--no-session-persistence",
    ...args,
  ];
  return new Promise((resolve, reject) => {
    const child = spawn("claude", argv, { cwd, env: cleanEnv(), stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      const events = out.split("\n").filter(Boolean).map((line) => JSON.parse(line));
      if (!events.some((event) => event.type === "result")) {
        reject(new Error(`claude exited ${code} without a result: ${err.slice(-2000)}`));
        return;
      }
      resolve(events);
    });
    // The prompt goes on stdin: several of the list-valued flags would otherwise swallow it.
    child.stdin.end(prompt);
  });
}

export function readJsonl(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf-8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

export function appendJsonl(file, row) {
  appendFileSync(file, `${JSON.stringify(row)}\n`);
}
