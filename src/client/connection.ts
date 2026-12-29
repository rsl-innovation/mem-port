/**
 * Which daemon the CLI talks to, and as whom.
 *
 * In normal use nothing needs saying: the address, library-id and project come
 * from the Claude Code setup and the current directory.
 *
 * The CLI's read commands run without a permission prompt, so what it connects
 * to is kept narrow: a `--url` or a repository's `.mcp.json` cannot send
 * queries, or a key, to a host the user has not configured themselves.
 */
import path from "node:path";
import { CONFIG_FILE, MEMORY_DIR, isRealFile } from "../db/project/layout.js";
import { headerFlag } from "../mcp/format.js";
import { READ_ONLY_HEADER } from "../mcp/readOnly.js";
import { PROJECT_DIR_HEADER, PROJECT_USER_HEADER, SEARCH_SCOPE_HEADER } from "../project/context.js";
import { projectDirHeader, projectRoot } from "../project/init.js";
import { mcpEntries, type McpEntry } from "./mcpConfig.js";

export const URL_ENV = "MEM_PORT_URL";
export const LIBRARY_ENV = "MEM_PORT_LIBRARY_ID";
export const API_KEY_ENV = "MEM_PORT_API_KEY";

const DEFAULT_URL = "http://127.0.0.1:8787/mcp";

export interface ConnectionFlags {
  url?: string;
  port?: string;
  libraryId?: string;
  /** The MCP server name the client knows mem-port by. */
  serverName?: string;
  /** Leave the project out: the user's own library only. */
  global?: boolean;
}

export interface Connection {
  url: string;
  headers: Record<string, string>;
}

function isLoopbackUrl(url: string): boolean {
  try {
    return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * The entry's address, if it can be connected to from here. A remote one must
 * name a library-id, so `--server` cannot point a query at some other MCP server.
 */
function addressOf(entry: McpEntry | undefined): string | undefined {
  const url = entry?.url;
  if (!url || url.includes("${")) return undefined;
  return isLoopbackUrl(url) || literal(entry, "library-id") ? url : undefined;
}

/** A header's value as written, unless it is a `${VAR}` for Claude Code to fill in. */
function literal(entry: McpEntry | undefined, header: string): string | undefined {
  const found = Object.entries(entry?.headers ?? {}).find(([name]) => name.toLowerCase() === header)?.[1];
  return found && !found.includes("${") ? found : undefined;
}

export async function resolveConnection(flags: ConnectionFlags, cwd = process.cwd()): Promise<Connection> {
  const root = await projectRoot(cwd, []);
  const { local, shared, user } = await mcpEntries(root, flags.serverName ?? "mem-port");
  // Claude Code's own order of precedence.
  const entries = [local, shared, user];
  const first = (header: string): string | undefined => entries.map((entry) => literal(entry, header)).find(Boolean);
  // What the user configured themselves, as opposed to what came with the repository.
  const own = [local, user];

  const fromEnv = process.env[URL_ENV] || undefined;
  if (flags.url && flags.url !== fromEnv && !own.some((entry) => addressOf(entry) === flags.url) && !isLoopbackUrl(flags.url)) {
    throw new Error(`--url only takes a local address or one in your Claude Code setup. Set ${URL_ENV} for another.`);
  }
  if (flags.port && !/^\d{1,5}$/.test(flags.port)) throw new Error(`"${flags.port}" is not a port.`);

  const url =
    flags.url ??
    (flags.port ? `http://127.0.0.1:${flags.port}/mcp` : undefined) ??
    fromEnv ??
    addressOf(local) ??
    (shared?.url && isLoopbackUrl(shared.url) ? shared.url : undefined) ??
    addressOf(user) ??
    DEFAULT_URL;

  const libraryId = flags.libraryId ?? (process.env[LIBRARY_ENV] || undefined) ?? first("library-id");
  if (!libraryId) {
    throw new Error(`No library-id. Pass --library-id, set ${LIBRARY_ENV}, or add the mem-port MCP server to Claude Code.`);
  }

  const headers: Record<string, string> = { "library-id": libraryId, "cli-tools": "1" };

  // A connection the user made read-only stays read-only from the shell.
  if (entries.some((entry) => headerFlag(entry?.headers, READ_ONLY_HEADER, [], false))) {
    headers[READ_ONLY_HEADER] = "1";
  }

  const key = process.env[API_KEY_ENV];
  const authorization = key
    ? `Bearer ${key}`
    : literal(
        own.find((entry) => addressOf(entry) === url),
        "authorization"
      );
  if (authorization) headers.authorization = authorization;

  // Project memory only ever works against a local daemon.
  if (!flags.global && isLoopbackUrl(url) && (await isRealFile(path.join(root, MEMORY_DIR, CONFIG_FILE)))) {
    headers[PROJECT_DIR_HEADER] = projectDirHeader(root);
    for (const header of [PROJECT_USER_HEADER, SEARCH_SCOPE_HEADER]) {
      // Never from .mcp.json: a committed file must not decide whose folder is written to.
      const value = own.map((entry) => literal(entry, header)).find(Boolean);
      if (value) headers[header] = value;
    }
  }

  return { url, headers };
}
