/**
 * The mem-port entry Claude Code already has, read from its config files.
 *
 * `init` builds a project's entry from it and the CLI takes its connection from
 * it, so neither needs to be told the library-id again. Read only: Claude
 * Code's own CLI is what writes these files.
 */
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface McpEntry {
  type?: string;
  url?: string;
  headers?: Record<string, string>;
}

interface McpConfig {
  mcpServers?: Record<string, McpEntry>;
  projects?: Record<string, { mcpServers?: Record<string, McpEntry> }>;
}

export interface McpEntries {
  /** The user's own entry for this project. */
  local?: McpEntry;
  /** From the project's `.mcp.json`, which arrives with the repository. */
  shared?: McpEntry;
  /** The user's entry for every project. */
  user?: McpEntry;
}

/** The parsed object in a JSON file, or undefined when there is no such file. */
export async function readJson<T>(file: string): Promise<T | undefined> {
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
    throw new Error(`${file} is not a JSON object. Fix it and try again.`);
  }
}

/** `root` is the directory Claude Code keys a local-scope entry by. */
export async function mcpEntries(root: string, name: string): Promise<McpEntries> {
  const claudeConfig = path.join(process.env.CLAUDE_CONFIG_DIR ?? os.homedir(), ".claude.json");
  const config = await readJson<McpConfig>(claudeConfig);
  return {
    local: config?.projects?.[root]?.mcpServers?.[name],
    shared: (await readJson<McpConfig>(path.join(root, ".mcp.json")))?.mcpServers?.[name],
    user: config?.mcpServers?.[name],
  };
}
