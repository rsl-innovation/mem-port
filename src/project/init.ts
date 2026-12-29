/**
 * `mem-port init`: make a project keep its own memory.
 *
 * Three things, each safe to repeat: create `.mem-port/` and the caller's folder
 * in it, record their handle and search scope in `.claude/settings.local.json`,
 * and register a local-scope MCP entry for the project that tells the daemon
 * where the project is. Claude Code's own CLI writes that entry, so this never
 * edits its config file directly.
 */
import { execFile } from "node:child_process";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { CONFIG_FILE, FORMAT_VERSION, MEMORY_DIR, isHandle, isRealDirectory, toHandle } from "../db/project/layout.js";
import { serverInstructions } from "../mcpClient.js";
import {
  PROJECT_DIR_HEADER,
  PROJECT_USER_ENV,
  SEARCH_SCOPES,
  SEARCH_SCOPE_ENV,
  settingsPath,
} from "./context.js";

const run = promisify(execFile);

export interface InitOptions {
  dir?: string;
  user?: string;
  searchScope?: string;
  libraryId?: string;
  port?: number;
  /** The MCP server name the client knows mem-port by. */
  serverName: string;
  register: boolean;
}

interface McpEntry {
  type?: string;
  url?: string;
  headers?: Record<string, string>;
}

interface McpConfig {
  mcpServers?: Record<string, McpEntry>;
  projects?: Record<string, { mcpServers?: Record<string, McpEntry> }>;
}

/** Git's answer, or undefined outside a repository or without git. */
async function git(cwd: string, ...args: string[]): Promise<string | undefined> {
  try {
    return (await run("git", args, { cwd })).stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function readJson<T>(file: string): Promise<T | undefined> {
  let raw: string;
  try {
    raw = await readFile(file, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
    return parsed as T;
  } catch {
    throw new Error(`${file} is not a JSON object. Fix it and run "mem-port init" again.`);
  }
}

/**
 * The directory Claude Code keys a local-scope entry by: the repository root,
 * and for a linked worktree the main checkout's.
 */
async function projectRoot(dir: string, report: string[]): Promise<string> {
  const start = await realpath(path.resolve(dir));
  const checkout = await git(start, "rev-parse", "--show-toplevel");
  const commonDir = await git(start, "rev-parse", "--path-format=absolute", "--git-common-dir");
  const main = commonDir && path.basename(commonDir) === ".git" ? path.dirname(commonDir) : checkout;
  const root = await realpath(main ?? start);

  if (checkout && (await realpath(checkout)) !== root) {
    report.push(
      `Warning: ${checkout} is a git worktree. Claude Code shares one MCP entry across worktrees, so project memory ` +
        `is read from and written to the main checkout, ${root}.`
    );
  } else if (root !== start) {
    report.push(`Using the repository root, ${root}: Claude Code keeps one MCP entry per repository.`);
  }
  return root;
}

async function createMemoryDir(root: string, handle: string, returning: boolean, report: string[]): Promise<void> {
  const memoryDir = path.join(root, MEMORY_DIR);
  await mkdir(memoryDir, { recursive: true });
  if (!(await isRealDirectory(memoryDir))) {
    throw new Error(`${memoryDir} is not a real directory; refusing to use it.`);
  }

  // Byte-identical for everyone, so two teammates running init first don't conflict.
  await writeFile(path.join(memoryDir, CONFIG_FILE), `${JSON.stringify({ formatVersion: FORMAT_VERSION })}\n`, {
    flag: "wx",
  }).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "EEXIST") throw err;
  });

  const folder = `${handle}-memory`;
  const own = path.join(memoryDir, folder);
  if ((await isRealDirectory(own)) && !returning) {
    report.push(
      `Note: ${MEMORY_DIR}/${folder}/ already exists and you will write into it. If it is a teammate's, run again with --user.`
    );
  }
  await mkdir(own, { recursive: true });
  report.push(`Project memory: ${memoryDir} (you write to ${folder}/; commit it to share)`);
}

async function register(root: string, options: InitOptions, report: string[]): Promise<void> {
  const name = options.serverName;
  const claudeConfig = path.join(process.env.CLAUDE_CONFIG_DIR ?? os.homedir(), ".claude.json");
  const config = await readJson<McpConfig>(claudeConfig);
  const local = config?.projects?.[root]?.mcpServers?.[name];
  const shared = (await readJson<McpConfig>(path.join(root, ".mcp.json")))?.mcpServers?.[name];
  const base = local ?? shared ?? config?.mcpServers?.[name];

  if (base && base.type !== "http") {
    report.push(
      `Not registered: the "${name}" MCP server is not an HTTP entry. Add the header ${PROJECT_DIR_HEADER}: ${root} to it yourself.`
    );
    return;
  }

  const libraryId = options.libraryId ?? base?.headers?.["library-id"];
  if (!libraryId) {
    throw new Error(`No "${name}" MCP server with a library-id was found. Pass --library-id to create one.`);
  }

  const url = options.port ? `http://127.0.0.1:${options.port}/mcp` : (base?.url ?? "http://127.0.0.1:8787/mcp");
  if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname)) {
    report.push(`Not registered: ${url} is not a local daemon, and project memory only works with one. Pass --port.`);
    return;
  }

  const entry: McpEntry = {
    ...base,
    type: "http",
    url,
    headers: {
      ...base?.headers,
      "library-id": libraryId,
      // HTTP headers carry ASCII only; the daemon decodes this.
      [PROJECT_DIR_HEADER]: /[^\x20-\x7e]|%/.test(root) ? encodeURI(root) : root,
    },
  };

  const manual = `claude mcp add-json ${name} '${JSON.stringify(entry)}' --scope local`;
  if (!options.register) {
    report.push(`Not registered (--no-register). To do it yourself, from ${root}:`, `  ${manual}`);
  } else if (isDeepStrictEqual(local, entry)) {
    report.push(`MCP entry "${name}" already points at this project.`);
  } else {
    const claude = (...args: string[]) => run("claude", ["mcp", ...args], { cwd: root });
    const add = (value: McpEntry) => claude("add-json", name, JSON.stringify(value), "--scope", "local");
    try {
      if (local) await claude("remove", name, "--scope", "local");
      await add(entry).catch(async (err: unknown) => {
        // Put back what was there rather than leave the project with no entry.
        if (local) await add(local);
        throw err;
      });
      report.push(`Registered MCP server "${name}" for this project (local scope). Restart Claude Code here to use it.`);
    } catch (err) {
      const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
      const reason = missing ? "the claude CLI is not on your PATH" : (err as Error).message.trim();
      report.push(`Not registered: ${reason}. To do it yourself, from ${root}:`, `  ${manual}`);
    }
  }

  await checkDaemon(url, entry.headers!, report);
}

/** An older daemon ignores the header without complaint, so ask it what it sees. */
async function checkDaemon(url: string, headers: Record<string, string>, report: string[]): Promise<void> {
  // Claude Code expands ${VAR} in headers; a probe cannot.
  const literal = Object.fromEntries(Object.entries(headers).filter(([, value]) => !value.includes("${")));
  try {
    const instructions = await serverInstructions(url, literal);
    if (instructions.includes("Project memory: ")) {
      report.push(`Checked: the daemon at ${url} sees this project.`);
    } else {
      report.push(
        `Warning: the daemon at ${url} does not use this project's memory. Upgrade it and restart it, ` +
          `and check that authentication is off.`
      );
    }
  } catch (err) {
    report.push(`Warning: could not check the daemon at ${url} (${(err as Error).message}). Start it with "mem-port serve".`);
  }
}

/** Returns what was done, one line per item. */
export async function initProject(options: InitOptions): Promise<string[]> {
  const report: string[] = [];
  const root = await projectRoot(options.dir ?? process.cwd(), report);

  // Read before anything is written, so a broken settings file changes nothing.
  const file = settingsPath(root);
  const settings = (await readJson<{ env?: Record<string, string> }>(file)) ?? {};
  const previousUser = settings.env?.[PROJECT_USER_ENV];

  const handle =
    options.user ??
    previousUser ??
    (toHandle((await git(root, "config", "user.name")) ?? "") || toHandle(os.userInfo().username));
  if (!isHandle(handle)) {
    throw new Error(`"${handle}" is not a usable handle: use lowercase letters, digits and dashes, e.g. --user alex`);
  }

  const scope = options.searchScope ?? settings.env?.[SEARCH_SCOPE_ENV] ?? "both";
  if (!(SEARCH_SCOPES as readonly string[]).includes(scope)) {
    throw new Error(`Unknown search scope "${scope}". Expected ${SEARCH_SCOPES.join(", ")}.`);
  }

  await createMemoryDir(root, handle, previousUser === handle, report);

  await mkdir(path.dirname(file), { recursive: true });
  const env = { ...settings.env, [PROJECT_USER_ENV]: handle, [SEARCH_SCOPE_ENV]: scope };
  await writeFile(file, `${JSON.stringify({ ...settings, env }, null, 2)}\n`, "utf-8");
  report.push(`Settings: you are "${handle}", search scope "${scope}" (${path.relative(root, file)})`);

  const inRepository = (await git(root, "rev-parse", "--is-inside-work-tree")) === "true";
  if (inRepository && (await git(root, "check-ignore", path.relative(root, file))) === undefined) {
    report.push(`Warning: ${path.relative(root, file)} is not ignored by git. It is personal; add it to .gitignore.`);
  }

  await register(root, options, report);
  return report;
}
