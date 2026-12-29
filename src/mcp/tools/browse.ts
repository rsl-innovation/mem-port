/**
 * Listing and opening records, for the `mem-port` CLI.
 *
 * The MCP tool set is built for recall: search for what matters to the task.
 * These walk the library instead, and are registered only for a request that
 * sends the `cli-tools` header, so other MCP clients keep the same tool list
 * and carry none of their description cost. They are reads, and go through the
 * same library, project scope and authorization as every other read.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { isProjectId } from "../../db/project/layout.js";
import type { LibraryStore } from "../../interfaces/store.interface.js";
import type { ServerDeps } from "../buildServer.js";
import { formatAdrNumber } from "../format.js";
import { originFields, resolveForRead } from "../resolveProject.js";

export const CLI_TOOLS_HEADER = "cli-tools";

export const BROWSE_KINDS = ["memories", "adrs", "skills", "episodes", "entities"] as const;
export type BrowseKind = (typeof BROWSE_KINDS)[number];

/** Which filters mean something for each kind. Any other is refused rather than silently ignored. */
const FILTERS: Record<BrowseKind, readonly string[]> = {
  memories: ["type", "status", "since"],
  adrs: ["status", "tag", "source", "since"],
  skills: ["status", "tag", "source", "since"],
  episodes: ["source", "since"],
  entities: ["type"],
};

/** Everything. Lists are cut to a page here so that `total` can be reported. */
const ALL = 1_000_000_000;

interface Filters {
  type?: string;
  status?: string;
  tag?: string;
  source?: string;
  since?: string;
}

const notBefore = (when: string, since: string | undefined): boolean =>
  since === undefined || Date.parse(when) >= Date.parse(since);

function entityOrigin(deps: ServerDeps, id: string): { origin?: "project" | "global" } {
  if (!deps.project) return {};
  return { origin: isProjectId(id) ? "project" : "global" };
}

async function rowsOf(deps: ServerDeps, store: LibraryStore, kind: BrowseKind, filters: Filters): Promise<object[]> {
  const { type, status, tag, source, since } = filters;
  switch (kind) {
    case "memories": {
      const rows = await store.memories.list({
        status: status ?? "active",
        memory_types: type ? [type] : undefined,
        since,
        limit: ALL,
      });
      return rows.map((row) => ({ ...row, ...originFields(deps, row.id) }));
    }
    case "adrs": {
      const rows = await store.adrs.list({ status, tag, source, limit: ALL });
      return rows
        .filter((row) => notBefore(row.decided_at, since))
        .map((row) => ({ ...row, adr: formatAdrNumber(row.number), ...originFields(deps, row.id) }));
    }
    case "skills": {
      const rows = await store.skills.list({ status: status ?? "active", tag, source, limit: ALL });
      return rows.filter((row) => notBefore(row.created_at, since)).map((row) => ({ ...row, ...originFields(deps, row.id) }));
    }
    case "episodes":
      return store.episodes.list({ source, since, limit: ALL });
    case "entities": {
      const rows = await store.entities.list({ entity_type: type, limit: ALL });
      return rows.map((row) => ({ ...row, ...entityOrigin(deps, row.id) }));
    }
  }
}

const isEpisodeId = (id: string): boolean => id.startsWith("episode:");
const isMemoryId = (id: string): boolean => id.startsWith("memory:") || /^project:[^:]+:memory:/.test(id);

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const failed = (message: string) => ({ content: [{ type: "text" as const, text: message }], isError: true });

export function registerBrowseTools(server: McpServer, deps: ServerDeps): void {
  server.registerTool(
    "browse_list",
    {
      description: "List the records of one kind, newest first (entities by name), with paging.",
      inputSchema: {
        kind: z.enum(BROWSE_KINDS),
        type: z.string().optional().describe("Memory type, or entity type."),
        status: z.string().optional(),
        tag: z.string().optional(),
        source: z.string().optional(),
        since: z.string().optional().describe("ISO 8601 date or timestamp."),
        limit: z.number().int().min(1).max(500).optional(),
        offset: z.number().int().min(0).optional(),
      },
    },
    async (args, extra) => {
      const unused = (["type", "status", "tag", "source", "since"] as const).filter(
        (name) => args[name] !== undefined && !FILTERS[args.kind].includes(name)
      );
      if (unused.length > 0) {
        return failed(`${args.kind} cannot be filtered by ${unused.join(", ")}. Use: ${FILTERS[args.kind].join(", ")}.`);
      }
      const since = args.since === undefined ? undefined : new Date(args.since);
      if (since && Number.isNaN(since.getTime())) return failed(`"${args.since}" is not a date.`);

      const store = await resolveForRead(extra, deps);
      const rows = await rowsOf(deps, store, args.kind, { ...args, since: since?.toISOString() });
      const offset = args.offset ?? 0;
      return json({ kind: args.kind, total: rows.length, offset, items: rows.slice(offset, offset + (args.limit ?? 20)) });
    }
  );

  server.registerTool(
    "browse_get",
    {
      description: "One memory or episode by record id, with the entities it mentions.",
      inputSchema: { id: z.string().min(1) },
    },
    async ({ id }, extra) => {
      if (!isMemoryId(id) && !isEpisodeId(id)) return failed(`"${id}" is not a memory or episode id.`);

      const store = await resolveForRead(extra, deps);
      const record = isEpisodeId(id) ? await store.episodes.getById(id) : await store.memories.getById(id);
      if (!record) return failed(`Nothing found for ${id}`);

      const entities = await store.graph.mentionedBy(id);
      return json({
        ...record,
        entities: entities.map((entity) => entity.name),
        ...(isEpisodeId(id) ? {} : originFields(deps, id)),
      });
    }
  );

  server.registerTool(
    "browse_stats",
    { description: "How many records the library holds, by kind.", inputSchema: {} },
    async (_args, extra) => {
      const store = await resolveForRead(extra, deps);

      const countBy = <T>(rows: T[], key: (row: T) => string): Record<string, number> =>
        rows.reduce<Record<string, number>>((counts, row) => {
          counts[key(row)] = (counts[key(row)] ?? 0) + 1;
          return counts;
        }, {});

      const memories = await store.memories.list({ limit: ALL });
      const active = memories.filter((row) => row.status === "active");
      const adrs = await store.adrs.list({ limit: ALL });

      return json({
        memories: { total: active.length, archived: memories.length - active.length, by_type: countBy(active, (r) => r.memory_type) },
        adrs: { total: adrs.length, by_status: countBy(adrs, (r) => r.status) },
        skills: { total: (await store.skills.list({ status: "active", limit: ALL })).length },
        episodes: { total: (await store.episodes.list({ limit: ALL })).length },
        entities: { total: (await store.entities.list({ limit: ALL })).length },
      });
    }
  );
}
