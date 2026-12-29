/**
 * Which project, if any, a request belongs to.
 *
 * The daemon cannot see a client's working directory, so the client names it in
 * a `project-dir` header (`mem-port init` registers that). Who is asking and how
 * far searches reach come from the project's `.claude/settings.local.json`, so
 * they can be changed without reconnecting; a header overrides the file, for
 * clients that have no such file.
 *
 * Only ever called for a local daemon with auth off: see daemon.ts.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { CONFIG_FILE, FORMAT_VERSION, MEMORY_DIR, isHandle, isRealDirectory, isRealFile } from "../db/project/layout.js";
import type { FlagHeaders } from "../mcp/format.js";

export const PROJECT_DIR_HEADER = "project-dir";
export const PROJECT_USER_HEADER = "project-user";
export const SEARCH_SCOPE_HEADER = "search-scope";

export const PROJECT_USER_ENV = "MEM_PORT_USER";
export const SEARCH_SCOPE_ENV = "MEM_PORT_SEARCH_SCOPE";

export const SEARCH_SCOPES = ["both", "project", "global"] as const;
export type SearchScope = (typeof SEARCH_SCOPES)[number];

export interface ProjectContext {
  /** What reads cover. */
  scope: SearchScope;
  /** The project directory. Absent when project memory cannot be used, with `problem` saying why. */
  root?: string;
  /** The caller's handle. Absent means project records can be read but not written. */
  user?: string;
  problem?: string;
}

export function settingsPath(projectDir: string): string {
  return path.join(projectDir, ".claude", "settings.local.json");
}

function headerValue(headers: FlagHeaders, name: string): string | undefined {
  const raw = headers?.[name];
  return (Array.isArray(raw) ? raw[0] : raw)?.trim() || undefined;
}

/** Non-ASCII paths cannot travel in a header as they are, so `init` percent-encodes them. */
function decodePath(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

async function settingsEnv(projectDir: string): Promise<Record<string, unknown>> {
  try {
    const parsed = JSON.parse(await readFile(settingsPath(projectDir), "utf-8")) as { env?: Record<string, unknown> };
    return parsed.env ?? {};
  } catch {
    // Missing or half-edited settings just mean the defaults apply.
    return {};
  }
}

/** Why `<dir>/.mem-port` cannot be used, or undefined when it can. */
async function problemWith(dir: string): Promise<string | undefined> {
  const memoryDir = path.join(dir, MEMORY_DIR);
  const configFile = path.join(memoryDir, CONFIG_FILE);
  if (!(await isRealDirectory(memoryDir)) || !(await isRealFile(configFile))) {
    return `${memoryDir} is not set up. Run "mem-port init" in the project.`;
  }
  try {
    const { formatVersion } = JSON.parse(await readFile(configFile, "utf-8")) as { formatVersion?: unknown };
    if (formatVersion !== FORMAT_VERSION) {
      return `${configFile} has format version ${String(formatVersion)}; this mem-port reads version ${FORMAT_VERSION}.`;
    }
  } catch {
    return `${configFile} is not valid JSON.`;
  }
  return undefined;
}

export async function resolveProjectContext(headers: FlagHeaders): Promise<ProjectContext | undefined> {
  const rawDir = headerValue(headers, PROJECT_DIR_HEADER);
  if (!rawDir) return undefined;

  const dir = decodePath(rawDir);
  const absolute = path.isAbsolute(dir);
  const env = absolute ? await settingsEnv(dir) : {};
  const fromEnv = (name: string): string | undefined => (typeof env[name] === "string" && env[name]) || undefined;

  const requested = headerValue(headers, SEARCH_SCOPE_HEADER) ?? fromEnv(SEARCH_SCOPE_ENV) ?? "both";
  // A misspelled value narrows the search rather than widening it.
  const scope = SEARCH_SCOPES.find((candidate) => candidate === requested) ?? "project";

  const problem = absolute ? await problemWith(dir) : `project-dir must be an absolute path, got "${dir}".`;
  if (problem) return { scope, problem };

  const user = headerValue(headers, PROJECT_USER_HEADER) ?? fromEnv(PROJECT_USER_ENV);
  return { scope, root: dir, user: user && isHandle(user) ? user : undefined };
}
