/**
 * The CLI's text output: one line per record in a list, whole records when
 * opened. Written for a model reading a shell, so ids always show and nothing
 * is padded or decorated.
 */

/** Tool results are our own JSON; the fields read here are all optional to the compiler. */
export type Row = Record<string, any>;

/**
 * Record text can come from a teammate's file, so terminal control characters
 * are dropped before it is printed.
 */
function clean(value: unknown): string {
  return String(value ?? "").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

function oneLine(value: unknown, max = 160): string {
  const text = clean(value).replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

const day = (value: unknown): string => clean(value).slice(0, 10);

const origin = (row: Row): string =>
  row.origin === "project" ? `  (project${row.author ? ` · ${clean(row.author)}` : ""})` : "";

const line = (...parts: unknown[]): string =>
  parts.filter((part) => part !== undefined && part !== null && part !== "").join("  ");

const tags = (row: Row): string => (row.tags?.length ? `[${oneLine(row.tags.join(", "), 60)}]` : "");

const score = (row: Row): string => (typeof row.score === "number" ? row.score.toFixed(2) : "");

export type Kind = "memories" | "adrs" | "skills" | "episodes" | "entities";

const ROWS: Record<Kind, (row: Row) => string> = {
  memories: (row) =>
    line(row.id, score(row), row.memory_type, day(row.created_at), oneLine(row.content), row.status === "archived" ? "[archived]" : "") +
    origin(row),
  adrs: (row) =>
    line(row.adr, score(row), row.status, day(row.decided_at), oneLine(row.title, 120), tags(row), row.id) + origin(row),
  skills: (row) => line(row.id, score(row), `${oneLine(row.name, 60)} — ${oneLine(row.description)}`) + origin(row),
  episodes: (row) => line(row.id, day(row.occurred_at), oneLine(row.source, 30), oneLine(row.title)),
  entities: (row) =>
    line(row.id, oneLine(row.entity_type, 30), oneLine(row.name, 80), oneLine(row.summary)) + origin(row),
};

export function rows(kind: Kind, items: Row[]): string {
  return items.length === 0 ? "Nothing found." : items.map(ROWS[kind]).join("\n");
}

/** A page of `list`, saying how to reach the rest. */
export function page(kind: Kind, result: { total: number; offset: number; items: Row[] }): string {
  const { total, offset, items } = result;
  if (items.length === 0) return total === 0 ? "Nothing found." : `Nothing at offset ${offset}; there are ${total}.`;
  const end = offset + items.length;
  const more = end < total ? ` More: --offset ${end}` : "";
  return `${rows(kind, items)}\n\n${offset + 1}-${end} of ${total}.${more}`;
}

/** A title, `label: value` lines for what is set, then titled blocks of text. */
function record(title: string, fields: Array<[string, unknown]>, blocks: Array<[string, unknown]>): string {
  const head = fields
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([label, value]) => `${label}: ${oneLine(value, 600)}`);
  const body = blocks
    .filter(([, value]) => Boolean(value))
    .map(([label, value]) => (label ? `\n## ${label}\n${clean(value)}` : `\n${clean(value)}`));
  return [oneLine(title, 300), ...head, ...body].join("\n");
}

const names = (values: unknown[] | undefined): string => (values ?? []).join(", ");

export function memory(row: Row): string {
  return record(
    row.id + origin(row),
    [
      ["type", row.memory_type],
      ["importance", row.importance],
      ["status", row.status],
      ["created", day(row.created_at)],
      ["updated", day(row.updated_at)],
      ["from episode", row.source_episode_id],
      ["entities", names(row.entities)],
    ],
    [["", row.content]]
  );
}

export function episode(row: Row): string {
  return record(
    row.title,
    [
      ["id", row.id],
      ["source", row.source],
      ["occurred", row.occurred_at],
      ["entities", names(row.entities)],
    ],
    [["", row.content]]
  );
}

export function adr(row: Row): string {
  const ref = (other: Row): string => `${other.adr} ${other.title} (${other.id})`;
  return record(
    `${row.adr} — ${row.title}${origin(row)}`,
    [
      ["id", row.id],
      ["status", row.status],
      ["archived", row.archived ? "yes" : ""],
      ["decided", day(row.decided_at)],
      ["tags", names(row.tags)],
      ["source", row.source],
      ["supersedes", row.supersedes ? ref(row.supersedes) : ""],
      ["superseded by", names((row.superseded_by ?? []).map(ref))],
      ["concerns", names((row.mentioned_entities ?? []).map((e: Row) => e.name))],
    ],
    [
      ["Context", row.context],
      ["Decision", row.decision],
      ["Consequences", row.consequences],
      ["Alternatives", row.alternatives],
    ]
  );
}

export function skill(row: Row): string {
  return record(
    row.name + origin(row),
    [
      ["id", row.id],
      ["when to use", row.description],
      ["tags", names(row.tags)],
      ["source", row.source],
      ["status", row.status],
      ["updated", day(row.updated_at)],
      ["entities", names((row.mentioned_entities ?? []).map((e: Row) => e.name))],
    ],
    [["", row.content]]
  );
}

export function entity(row: Row): string {
  const attributes = Object.keys(row.attributes ?? {}).length ? JSON.stringify(row.attributes) : "";
  const list = (items: Row[] | undefined, show: (item: Row) => string): string => (items ?? []).map(show).join("\n");
  return record(
    row.name,
    [
      ["id", row.id],
      ["type", row.entity_type],
      ["attributes", attributes],
      ["summary", row.summary],
    ],
    [
      ["Relations", list(row.related_entities, (r) => `${oneLine(r.relation_type, 40)} -> ${oneLine(r.name, 80)}`)],
      ["Memories", list(row.mentioned_by_memories, (m) => line(m.id, oneLine(m.content)) + origin(m))],
      ["Episodes", list(row.mentioned_by_episodes, (e) => line(e.id, oneLine(e.title)))],
      ["Skills", list(row.mentioned_by_skills, (s) => line(s.id, oneLine(s.name)) + origin(s))],
      ["Decisions", list(row.mentioned_by_adrs, (a) => line(a.adr, oneLine(a.title, 120), a.id) + origin(a))],
    ]
  );
}

export function stats(result: Row): string {
  const breakdown = (counts: Row | undefined): string => {
    const parts = Object.entries(counts ?? {}).map(([key, n]) => `${n} ${oneLine(key, 30)}`);
    return parts.length ? ` (${parts.join(", ")})` : "";
  };
  const { memories, adrs, skills, episodes, entities } = result;
  const archived = memories.archived ? `, plus ${memories.archived} archived` : "";
  return [
    `memories: ${memories.total}${breakdown(memories.by_type)}${archived}`,
    `adrs: ${adrs.total}${breakdown(adrs.by_status)}`,
    `skills: ${skills.total}`,
    `episodes: ${episodes.total}`,
    `entities: ${entities.total}`,
  ].join("\n");
}
