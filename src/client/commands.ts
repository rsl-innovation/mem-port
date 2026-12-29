/**
 * The `mem-port` subcommands for browsing and editing a library.
 *
 * Each one is a call, or a few, to the same tools an MCP client uses, against
 * the running daemon. The embedded database belongs to the daemon, so there is
 * deliberately no path from here to the files underneath it.
 */
import { readFile } from "node:fs/promises";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { parse as parseYaml } from "yaml";
import { isProjectId } from "../db/project/layout.js";
import { callTool, firstText } from "../mcpClient.js";
import { PROJECT_DIR_HEADER, PROJECT_USER_HEADER, SEARCH_SCOPE_HEADER } from "../project/context.js";
import { resolveConnection, type Connection } from "./connection.js";
import * as format from "./format.js";

export const COMMANDS = ["search", "list", "show", "entity", "stats", "save", "forget", "relate"] as const;
export type Command = (typeof COMMANDS)[number];

export const COMMAND_USAGE = `  mem-port search <query> [--type memory|adr|skill] [--limit <n>]
  mem-port list <memories|adrs|skills|episodes|entities> [--type <t>] [--status <s>] [--tag <t>] [--source <s>]
                [--since <date>] [--limit <n>] [--offset <n>]
  mem-port show <id | ADR-0007 | skill name>
  mem-port entity <name>
  mem-port stats
  mem-port save memory [<text> | --file <path|->] [--type <t>] [--importance <0..1>] [--entity <name>]...
  mem-port save adr [--file <yaml|->] [--title <t>] [--context <t>] [--decision <t>] [--consequences <t>]
                [--alternatives <t>] [--status <s>] [--supersedes <ref>] [--tag <t>]... [--entity <name>]...
  mem-port save skill --name <n> --description <when to use> (<text> | --file <path|->) [--tag <t>]... [--entity <name>]...
  mem-port save episode --title <t> (<text> | --file <path|->) [--entity <name>]...
  mem-port forget <id> [--hard]
  mem-port relate <from entity> <relation> <to entity>

  All of these also take --json, --global (leave the project out), --library-id <id>, --port <port>,
  --url <url> and --server <mcp server name>.`;

const SHARED = {
  json: { type: "boolean" },
  global: { type: "boolean" },
  "library-id": { type: "string" },
  port: { type: "string" },
  url: { type: "string" },
  server: { type: "string" },
} satisfies ParseArgsConfig["options"];

type Values = Record<string, string | boolean | string[] | undefined>;

interface Invocation {
  connection: Connection;
  values: Values;
  args: string[];
}

const text = (values: Values, name: string): string | undefined => values[name] as string | undefined;
const many = (values: Values, name: string): string[] | undefined => values[name] as string[] | undefined;

function number(values: Values, name: string): number | undefined {
  const raw = text(values, name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(value)) throw new Error(`--${name} needs a number, got "${raw}".`);
  return value;
}

/** A tool's reply as text, with the daemon's errors put in the CLI's terms. */
async function call(connection: Connection, tool: string, args: Record<string, unknown>): Promise<string> {
  try {
    return firstText(await callTool(connection.url, connection.headers["library-id"], tool, args, connection.headers)) ?? "";
  } catch (err) {
    const message = (err as Error).message.replace(/^Tool error: /, "").replace(/^MCP error(?: -\d+)?: /, "");
    if (/^Tool browse_\w+ not found/.test(message)) {
      throw new Error("The mem-port daemon is older than this CLI. Upgrade it and restart it.");
    }
    if (/^Tool \w+ not found/.test(message)) {
      throw new Error("This connection is read-only, so nothing can be saved or forgotten through it.");
    }
    throw new Error(message);
  }
}

const read = async (connection: Connection, tool: string, args: Record<string, unknown>): Promise<any> =>
  JSON.parse(await call(connection, tool, args));

const print = (values: Values, value: unknown, human: () => string): string =>
  values.json ? JSON.stringify(value, null, 2) : human();

/** What kind of record a reference points at, and the call that opens it. */
type Target = { kind: "memory" | "episode" | "adr" | "skill" | "entity"; tool: string; args: Record<string, unknown> };

function target(ref: string): Target {
  const projectKind = isProjectId(ref) ? ref.split(":")[2] : undefined;
  if (ref.startsWith("memory:") || projectKind === "memory") return { kind: "memory", tool: "browse_get", args: { id: ref } };
  if (ref.startsWith("episode:")) return { kind: "episode", tool: "browse_get", args: { id: ref } };
  if (ref.startsWith("adr:") || projectKind === "adr") return { kind: "adr", tool: "get_adr", args: { id: ref } };
  const numbered = /^(?:adr-)?(\d+)$/i.exec(ref);
  if (numbered) return { kind: "adr", tool: "get_adr", args: { number: Number(numbered[1]) } };
  if (ref.startsWith("skill:") || projectKind === "skill") return { kind: "skill", tool: "get_skill", args: { id: ref } };
  if (ref.startsWith("entity:") || ref.startsWith("project:entity:")) {
    return { kind: "entity", tool: "get_entity", args: { id: ref } };
  }
  return { kind: "skill", tool: "get_skill", args: { name: ref } };
}

const SEARCHES = {
  memory: { tool: "search_memory", kind: "memories", heading: "Memories" },
  adr: { tool: "search_adrs", kind: "adrs", heading: "Decisions" },
  skill: { tool: "search_skills", kind: "skills", heading: "Skills" },
} as const;

async function search({ connection, values, args }: Invocation): Promise<string> {
  const query = args.join(" ");
  if (!query) throw new Error("Say what to search for: mem-port search <query>");

  const type = text(values, "type");
  if (type !== undefined && !(type in SEARCHES)) throw new Error(`--type is memory, adr or skill, got "${type}".`);
  const wanted = type ? [SEARCHES[type as keyof typeof SEARCHES]] : Object.values(SEARCHES);
  const limit = number(values, "limit") ?? (type ? 10 : 5);

  const found = await Promise.all(wanted.map(async (s) => ({ ...s, rows: await read(connection, s.tool, { query, limit }) })));
  return print(values, Object.fromEntries(found.map((s) => [s.kind, s.rows])), () =>
    found.map((s) => `# ${s.heading}\n${format.rows(s.kind, s.rows)}`).join("\n\n")
  );
}

const KINDS: format.Kind[] = ["memories", "adrs", "skills", "episodes", "entities"];

async function list({ connection, values, args }: Invocation): Promise<string> {
  const kind = args[0] as format.Kind;
  if (args.length !== 1 || !KINDS.includes(kind)) throw new Error(`Say what to list: ${KINDS.join(", ")}.`);

  const result = await read(connection, "browse_list", {
    kind,
    type: text(values, "type"),
    status: text(values, "status"),
    tag: text(values, "tag"),
    source: text(values, "source"),
    since: text(values, "since"),
    limit: number(values, "limit"),
    offset: number(values, "offset"),
  });
  return print(values, result, () => format.page(kind, result));
}

async function show({ connection, values, args }: Invocation): Promise<string> {
  const ref = args.join(" ");
  if (!ref) throw new Error("Say what to show: an id, an ADR number or a skill name.");

  const { kind, tool, args: toolArgs } = target(ref);
  const result = await read(connection, tool, toolArgs);
  return print(values, result, () => format[kind](result));
}

async function entity({ connection, values, args }: Invocation): Promise<string> {
  const name = args.join(" ");
  if (!name) throw new Error("Say which entity: mem-port entity <name>");

  const lookup = /^(project:)?entity:/.test(name) ? { id: name } : { name };
  const result = await read(connection, "get_entity", lookup);
  return print(values, result, () => format.entity(result));
}

async function stats({ connection, values, args }: Invocation): Promise<string> {
  if (args.length > 0) throw new Error("mem-port stats takes no arguments.");
  const result = await read(connection, "browse_stats", {});
  return print(values, result, () => format.stats(result));
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf-8");
}

/** `--file` contents. `-` means stdin, which is only ever read when asked for, so nothing hangs waiting on it. */
async function fromFile(values: Values): Promise<string | undefined> {
  const file = text(values, "file");
  if (file === undefined) return undefined;
  return (file === "-" ? await readStdin() : await readFile(file, "utf-8")).trimEnd();
}

async function body(values: Values, words: string[]): Promise<string> {
  const file = await fromFile(values);
  if (file !== undefined && words.length > 0) throw new Error("Give the text as an argument or with --file, not both.");
  const content = file ?? words.join(" ");
  if (!content) throw new Error("No text to save: pass it as an argument, or with --file <path> (--file - for stdin).");
  return content;
}

const ADR_FIELDS = ["title", "context", "decision", "consequences", "alternatives", "status", "supersedes", "source"];

async function adrArgs(values: Values, words: string[]): Promise<Record<string, unknown>> {
  if (words.length > 0) throw new Error("An ADR is given with --title, --context and --decision, or as YAML with --file.");

  const document = await fromFile(values);
  const parsed: unknown = document === undefined ? {} : parseYaml(document);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("The ADR file must be YAML fields: title, context, decision, ...");
  }

  const args: Record<string, unknown> = { ...parsed };
  for (const field of ADR_FIELDS) {
    if (text(values, field) !== undefined) args[field] = text(values, field);
  }
  if (text(values, "decided-at") !== undefined) args.decided_at = text(values, "decided-at");
  if (many(values, "tag")) args.tags = many(values, "tag");
  if (many(values, "entity")) args.entity_refs = many(values, "entity");
  for (const field of ["title", "context", "decision"]) {
    if (!args[field]) throw new Error(`An ADR needs --${field}, or "${field}:" in the --file.`);
  }
  return args;
}

/** Recorded as the writer when `--source` does not say. */
const SOURCE = "cli";

async function save({ connection, values, args }: Invocation): Promise<string> {
  const [kind, ...words] = args;
  const entity_refs = many(values, "entity");
  const source = text(values, "source") ?? SOURCE;

  const request = async (): Promise<[string, Record<string, unknown>]> => {
    switch (kind) {
      case "memory":
        return [
          "save_memory",
          {
            content: await body(values, words),
            memory_type: text(values, "type"),
            importance: number(values, "importance"),
            source_episode_id: text(values, "source-episode"),
            entity_refs,
          },
        ];
      case "adr":
        return ["save_adr", { source: SOURCE, ...(await adrArgs(values, words)) }];
      case "skill": {
        const name = text(values, "name");
        const description = text(values, "description");
        if (!name || !description) throw new Error("A skill needs --name and --description (when to use it).");
        return [
          "save_skill",
          { name, description, content: await body(values, words), tags: many(values, "tag"), source, entity_refs },
        ];
      }
      case "episode": {
        const title = text(values, "title");
        if (!title) throw new Error("An episode needs --title.");
        return [
          "save_episode",
          { title, content: await body(values, words), source, occurred_at: text(values, "occurred-at"), entity_refs },
        ];
      }
      default:
        throw new Error("Say what to save: memory, adr, skill or episode.");
    }
  };

  const [tool, toolArgs] = await request();
  const message = await call(connection, tool, toolArgs);
  return print(values, { message }, () => message);
}

const FORGETTABLE = {
  memory: ["forget_memory", "memory_id"],
  adr: ["forget_adr", "adr_id"],
  skill: ["forget_skill", "skill_id"],
} as const;

async function forget({ connection, values, args }: Invocation): Promise<string> {
  const [id] = args;
  const kind = id === undefined ? undefined : target(id).kind;
  // By id only: a name or a number can point somewhere other than expected.
  if (args.length !== 1 || !id.includes(":") || !kind || kind === "episode" || kind === "entity") {
    throw new Error("Say which record by its id: a memory, ADR or skill. Episodes and entities cannot be forgotten.");
  }

  // A record of the user's own is reachable even where searches cover only the project.
  const reach = isProjectId(id)
    ? connection
    : {
        ...connection,
        headers: Object.fromEntries(
          Object.entries(connection.headers).filter(
            ([name]) => ![PROJECT_DIR_HEADER, PROJECT_USER_HEADER, SEARCH_SCOPE_HEADER].includes(name)
          )
        ),
      };

  // Forgetting an id that does not exist would report success, so look first.
  const { tool, args: lookup } = target(id);
  await call(reach, tool, lookup);

  const [forgetTool, argument] = FORGETTABLE[kind];
  const message = await call(reach, forgetTool, { [argument]: id, hard: values.hard === true ? true : undefined });
  return print(values, { message }, () => message);
}

async function relate({ connection, values, args }: Invocation): Promise<string> {
  if (args.length !== 3) throw new Error("mem-port relate <from entity> <relation> <to entity>");
  const [from_entity, relation_type, to_entity] = args;
  const message = await call(connection, "relate_entities", { from_entity, relation_type, to_entity });
  return print(values, { message }, () => message);
}

const string = { type: "string" } as const;
const repeated = { type: "string", multiple: true } as const;

const SPECS: Record<Command, { run: (invocation: Invocation) => Promise<string>; options: ParseArgsConfig["options"] }> = {
  search: { run: search, options: { type: string, limit: string } },
  list: {
    run: list,
    options: { type: string, status: string, tag: string, source: string, since: string, limit: string, offset: string },
  },
  show: { run: show, options: {} },
  entity: { run: entity, options: {} },
  stats: { run: stats, options: {} },
  save: {
    run: save,
    options: {
      file: string,
      type: string,
      importance: string,
      entity: repeated,
      tag: repeated,
      title: string,
      context: string,
      decision: string,
      consequences: string,
      alternatives: string,
      status: string,
      supersedes: string,
      source: string,
      name: string,
      description: string,
      "decided-at": string,
      "occurred-at": string,
      "source-episode": string,
    },
  },
  forget: { run: forget, options: { hard: { type: "boolean" } } },
  relate: { run: relate, options: {} },
};

/** Runs one subcommand, as from `cwd`, and returns what to print. */
export async function runCommand(command: Command, argv: string[], cwd = process.cwd()): Promise<string> {
  const spec = SPECS[command];
  const parsed = parseArgs({ args: argv, allowPositionals: true, options: { ...SHARED, ...spec.options } });
  const values = parsed.values as Values;
  const connection = await resolveConnection({
    url: text(values, "url"),
    port: text(values, "port"),
    libraryId: text(values, "library-id"),
    serverName: text(values, "server"),
    global: values.global === true,
  }, cwd);
  return spec.run({ connection, values, args: parsed.positionals });
}
