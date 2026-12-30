/**
 * Project memory as a `LibraryStore`, so the existing services and tools work
 * on files the same way they work on a database.
 *
 * There are two views over the same folder. The "team" view reads every
 * author's records and writes nothing. The "own" view writes only its author's
 * folder. Write tools are only ever handed the own view, so one person's
 * mem-port cannot modify another's records, and two people never edit the same
 * file.
 *
 * Episodes, relations and export/import stay in the global library.
 */
import type { EmbeddingProvider } from "../../embeddings/provider.js";
import type { AdrDetail, AdrHit, AdrListFilter, AdrPatch, AdrSearchFilter, AdrSummary, NewAdr } from "../../interfaces/adrs.interface.js";
import type { EntityRef, Id, Vector } from "../../interfaces/common.interface.js";
import type { EntityDetail, EntityListFilter, EntityListing, EntityLookup } from "../../interfaces/entities.interface.js";
import type { Memory, MemoryHit, MemoryListFilter, MemoryListing, MemoryPatch, MemorySearchFilter, NewMemory } from "../../interfaces/memories.interface.js";
import type { NewSkill, SkillDetail, SkillHit, SkillIdentity, SkillListFilter, SkillPatch, SkillSearchFilter, SkillSummary } from "../../interfaces/skills.interface.js";
import type { AdrStore, EntityStore, GraphStore, LibraryStore, MemoryStore, SkillStore } from "../../interfaces/store.interface.js";
import { formatAdrNumber } from "../../mcp/format.js";
import { cosine, embedAll } from "./embeddingCache.js";
import { formatProjectId, listAuthors, listKeys, newStem, parseProjectId, readRecordText, removeRecord, writeRecordText, type RecordKey, type RecordKind } from "./layout.js";
import { decodeRecord, encodeRecord, type AdrData, type DataByKind, type MemoryData, type SkillData } from "./records.js";
import { unsupported } from "./unsupported.js";

export interface ProjectStoreOptions {
  /** The project directory, i.e. the parent of `.mem-port/`. */
  root: string;
  libraryId: string;
  embeddings: EmbeddingProvider;
  /** Who is asking. Required to write. */
  author?: string;
  view: "team" | "own";
}

interface Loaded<K extends RecordKind> {
  id: Id;
  author: string;
  data: DataByKind[K];
}

const ENTITY_PREFIX = "project:entity:";

const now = (): string => new Date().toISOString();

const entityRefs = (names: string[]): EntityRef[] => names.map((name) => ({ id: `${ENTITY_PREFIX}${name}`, name }));

/** Newest first; ISO-8601 strings in one format order correctly as strings. */
const newest = (a: string, b: string): number => (a < b ? 1 : a > b ? -1 : 0);

class ProjectFiles {
  constructor(readonly options: ProjectStoreOptions) {}

  get embeddings(): EmbeddingProvider {
    return this.options.embeddings;
  }

  /** A record that cannot be parsed is reported and skipped, never repaired or overwritten. */
  async load<K extends RecordKind>(kind: K, id: Id): Promise<Loaded<K> | null> {
    const key = parseProjectId(id);
    if (!key || key.kind !== kind) return null;
    const text = await readRecordText(this.options.root, key);
    if (text === null) return null;
    try {
      return { id, author: key.author, data: decodeRecord(kind, text) };
    } catch (err) {
      console.error(`mem-port: skipping unreadable project record ${id}: ${err instanceof Error ? err.message : err}`);
      return null;
    }
  }

  async loadAll<K extends RecordKind>(kind: K): Promise<Array<Loaded<K>>> {
    const rows: Array<Loaded<K>> = [];
    for (const author of await listAuthors(this.options.root)) {
      for (const key of await listKeys(this.options.root, author, kind)) {
        const row = await this.load(kind, formatProjectId(key));
        if (row) rows.push(row);
      }
    }
    return rows;
  }

  writer(): string {
    if (this.options.view !== "own" || !this.options.author) {
      throw new Error('Project memory is read-only here. Run "mem-port init" in the project to set your handle.');
    }
    return this.options.author;
  }

  owns(id: Id): boolean {
    return parseProjectId(id)?.author === this.writer();
  }

  private ownedKey(kind: RecordKind, id: Id): RecordKey {
    const author = this.writer();
    const key = parseProjectId(id);
    if (!key || key.kind !== kind) throw new Error(`"${id}" is not a project ${kind} id`);
    if (key.author !== author) {
      throw new Error(`${id} belongs to ${key.author} and is read-only: you can only change your own records`);
    }
    return key;
  }

  async create<K extends RecordKind>(kind: K, label: string, data: DataByKind[K]): Promise<Id> {
    const key = { author: this.writer(), kind, stem: newStem(label) };
    await writeRecordText(this.options.root, key, encodeRecord(data));
    return formatProjectId(key);
  }

  async change<K extends RecordKind>(kind: K, id: Id, apply: (data: DataByKind[K]) => void): Promise<void> {
    const key = this.ownedKey(kind, id);
    const text = await readRecordText(this.options.root, key);
    if (text === null) throw new Error(`No project ${kind} found for ${id}`);
    // Decoding throws on a damaged file, which is what stops it being rewritten.
    const data = decodeRecord(kind, text);
    apply(data);
    data.updated_at = now();
    await writeRecordText(this.options.root, key, encodeRecord(data));
  }

  async remove(kind: RecordKind, id: Id): Promise<void> {
    await removeRecord(this.options.root, this.ownedKey(kind, id));
  }

  async rank<T>(rows: T[], textOf: (row: T) => string, query: Vector, limit: number): Promise<Array<{ row: T; score: number }>> {
    const vectors = await embedAll(this.embeddings, rows.map(textOf));
    return rows
      .map((row, index) => ({ row, score: cosine(query, vectors[index]) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }
}

/** Copy only the fields a patch actually sets. */
function assign<T extends object>(target: T, patch: object, fields: readonly string[]): void {
  for (const field of fields) {
    const value = (patch as Record<string, unknown>)[field];
    if (value !== undefined && value !== null) (target as Record<string, unknown>)[field] = value;
  }
}

class ProjectMemoryStore implements MemoryStore {
  constructor(private readonly files: ProjectFiles) {}

  create(input: NewMemory): Promise<Id> {
    const at = now();
    // No source_episode_id: episodes are private to the global library.
    return this.files.create("memory", input.content.split(/\s+/).slice(0, 6).join(" "), {
      content: input.content,
      memory_type: input.memory_type ?? "fact",
      importance: input.importance ?? 0.5,
      status: input.status ?? "active",
      entities: [],
      created_at: at,
      updated_at: at,
    });
  }

  update(id: Id, patch: MemoryPatch): Promise<void> {
    return this.files.change("memory", id, (data: MemoryData) => assign(data, patch, ["content", "memory_type", "importance", "status"]));
  }

  archive(id: Id): Promise<void> {
    return this.files.change("memory", id, (data) => void (data.status = "archived"));
  }

  remove(id: Id): Promise<void> {
    return this.files.remove("memory", id);
  }

  async search(vector: Vector, filter: MemorySearchFilter): Promise<MemoryHit[]> {
    const rows = (await this.files.loadAll("memory")).filter(
      ({ data }) =>
        (filter.status === undefined || data.status === filter.status) &&
        (!filter.memory_types?.length || filter.memory_types.includes(data.memory_type))
    );
    const ranked = await this.files.rank(rows, ({ data }) => data.content, vector, filter.limit);
    return ranked.map(({ row, score }) => ({
      id: row.id,
      content: row.data.content,
      memory_type: row.data.memory_type,
      importance: row.data.importance,
      score,
    }));
  }

  async list(filter: MemoryListFilter): Promise<MemoryListing[]> {
    return (await this.files.loadAll("memory"))
      .filter(
        ({ data }) =>
          (filter.status === undefined || data.status === filter.status) &&
          (!filter.memory_types?.length || filter.memory_types.includes(data.memory_type)) &&
          (filter.since === undefined || Date.parse(data.created_at) >= Date.parse(filter.since))
      )
      .sort((a, b) => newest(a.data.created_at, b.data.created_at))
      .slice(0, filter.limit)
      .map(({ id, data }) => ({
        id,
        content: data.content,
        memory_type: data.memory_type,
        importance: data.importance,
        status: data.status,
        created_at: data.created_at,
      }));
  }

  async getById(id: Id): Promise<Memory | null> {
    const row = await this.files.load("memory", id);
    if (!row) return null;
    const { data } = row;
    return {
      id: row.id,
      content: data.content,
      memory_type: data.memory_type,
      importance: data.importance,
      status: data.status,
      created_at: data.created_at,
      updated_at: data.updated_at,
    };
  }

  listAll = unsupported("memories.listAll");
  hashIndex = unsupported("memories.hashIndex");
}

class ProjectSkillStore implements SkillStore {
  constructor(private readonly files: ProjectFiles) {}

  create(input: NewSkill): Promise<Id> {
    const at = now();
    return this.files.create("skill", input.name, {
      name: input.name,
      description: input.description,
      content: input.content,
      tags: input.tags,
      source: input.source,
      status: input.status ?? "active",
      entities: [],
      created_at: input.created_at ?? at,
      updated_at: at,
    });
  }

  update(id: Id, patch: SkillPatch): Promise<void> {
    return this.files.change("skill", id, (data: SkillData) => assign(data, patch, ["description", "content", "tags", "source", "status"]));
  }

  archive(id: Id): Promise<void> {
    return this.files.change("skill", id, (data) => void (data.status = "archived"));
  }

  remove(id: Id): Promise<void> {
    return this.files.remove("skill", id);
  }

  /**
   * In the own view, only the author's skills: saving one must revise yours,
   * not collide with a teammate's of the same name. In the team view, yours
   * come first, then whoever edited theirs most recently.
   */
  async findByName(name: string, opts?: { status?: string }): Promise<SkillIdentity[]> {
    const { view, author } = this.files.options;
    return (await this.files.loadAll("skill"))
      .filter((row) => row.data.name === name && (opts?.status === undefined || row.data.status === opts.status))
      .filter((row) => view === "team" || row.author === author)
      .sort((a, b) => Number(b.author === author) - Number(a.author === author) || newest(a.data.updated_at, b.data.updated_at))
      .map((row) => ({ id: row.id, name: row.data.name, status: row.data.status, created_at: row.data.created_at }));
  }

  /** Git already holds every earlier version, so no archived copy is made. */
  async getForArchive(): Promise<NewSkill | null> {
    return null;
  }

  async getById(id: Id): Promise<SkillDetail | null> {
    const row = await this.files.load("skill", id);
    if (!row) return null;
    const { data } = row;
    return {
      id: row.id,
      name: data.name,
      description: data.description,
      content: data.content,
      tags: data.tags,
      source: data.source,
      status: data.status,
      created_at: data.created_at,
      updated_at: data.updated_at,
      mentioned_entities: entityRefs(data.entities),
    };
  }

  async list(filter: SkillListFilter): Promise<SkillSummary[]> {
    return (await this.files.loadAll("skill"))
      .filter(
        ({ data }) =>
          (filter.status === undefined || data.status === filter.status) &&
          (filter.tag === undefined || data.tags.includes(filter.tag)) &&
          (filter.source === undefined || data.source === filter.source)
      )
      .sort((a, b) => newest(a.data.created_at, b.data.created_at))
      .slice(0, filter.limit)
      .map(({ id, data }) => ({
        id,
        name: data.name,
        description: data.description,
        tags: data.tags,
        source: data.source,
        created_at: data.created_at,
      }));
  }

  async search(vector: Vector, filter: SkillSearchFilter): Promise<SkillHit[]> {
    const rows = (await this.files.loadAll("skill")).filter(
      ({ data }) =>
        (filter.status === undefined || data.status === filter.status) &&
        (!filter.tags?.length || filter.tags.some((tag) => data.tags.includes(tag)))
    );
    // The same text save_skill embeds for a global skill, so scores compare.
    const ranked = await this.files.rank(rows, ({ data }) => `${data.name}\n${data.description}`, vector, filter.limit);
    return ranked.map(({ row, score }) => ({
      id: row.id,
      name: row.data.name,
      description: row.data.description,
      tags: row.data.tags,
      source: row.data.source,
      score,
    }));
  }

  listAll = unsupported("skills.listAll");
  hashIndex = unsupported("skills.hashIndex");
}

class ProjectAdrStore implements AdrStore {
  constructor(private readonly files: ProjectFiles) {}

  /**
   * Every ADR, with "superseded" worked out from the links.
   *
   * Superseding a teammate's decision must not edit their file, so the newer
   * record's `supersedes` is the only thing guaranteed to say it.
   */
  private async all(): Promise<Array<Loaded<"adr">>> {
    const rows = await this.files.loadAll("adr");
    const replaced = new Set(rows.filter((row) => !row.data.archived).map((row) => row.data.supersedes));
    return rows.map((row) => (replaced.has(row.id) ? { ...row, data: { ...row.data, status: "superseded" } } : row));
  }

  private byNumber(rows: Array<Loaded<"adr">>, number: number): Loaded<"adr"> | null {
    const matches = rows.filter((row) => row.data.number === number);
    if (matches.length > 1) {
      throw new Error(
        `${formatAdrNumber(number)} is used by more than one project record (saved on separate branches). ` +
          `Pass the id instead: ${matches.map((row) => row.id).join(", ")}`
      );
    }
    return matches[0] ?? null;
  }

  /** Counts every author's records; separate branches can still pick the same number. */
  async nextNumber(): Promise<number> {
    return (await this.files.loadAll("adr")).reduce((max, row) => Math.max(max, row.data.number), 0) + 1;
  }

  async resolveRef(ref: string | number): Promise<Id | null> {
    if (typeof ref === "string" && ref.includes(":")) {
      return (await this.files.load("adr", ref))?.id ?? null;
    }
    const number = typeof ref === "number" ? ref : Number(ref.replace(/^ADR-/i, ""));
    if (!Number.isInteger(number)) return null;
    return this.byNumber(await this.all(), number)?.id ?? null;
  }

  create(input: NewAdr): Promise<Id> {
    const at = now();
    return this.files.create("adr", input.title, {
      number: input.number,
      title: input.title,
      context: input.context,
      decision: input.decision,
      ...(input.consequences === undefined ? {} : { consequences: input.consequences }),
      ...(input.alternatives === undefined ? {} : { alternatives: input.alternatives }),
      status: input.status ?? "proposed",
      ...(input.supersedes_id ? { supersedes: input.supersedes_id } : {}),
      tags: input.tags ?? [],
      source: input.source ?? "manual",
      archived: input.archived ?? false,
      entities: [],
      decided_at: input.decided_at ?? at,
      created_at: at,
      updated_at: at,
    });
  }

  async update(id: Id, patch: AdrPatch): Promise<void> {
    // saveAdr marks the replaced record; for a teammate's that is derived instead.
    if (patch.status === "superseded" && Object.keys(patch).length === 1 && !this.files.owns(id)) return;
    await this.files.change("adr", id, (data: AdrData) =>
      assign(data, patch, ["title", "context", "decision", "consequences", "alternatives", "status", "tags", "source", "archived", "decided_at"])
    );
  }

  archive(id: Id): Promise<void> {
    return this.files.change("adr", id, (data) => void (data.archived = true));
  }

  remove(id: Id): Promise<void> {
    return this.files.remove("adr", id);
  }

  setSupersedes(id: Id, target: Id | null): Promise<void> {
    return this.files.change("adr", id, (data) => {
      if (target) data.supersedes = target;
      else delete data.supersedes;
    });
  }

  /** Only the author's own links; a teammate's dangling one simply resolves to nothing. */
  async clearSupersedesPointingAt(id: Id): Promise<void> {
    // forget_adr calls this before remove: change nothing if remove is going to refuse.
    if (!this.files.owns(id)) return;

    for (const row of await this.files.loadAll("adr")) {
      if (row.data.supersedes === id && this.files.owns(row.id)) {
        await this.setSupersedes(row.id, null);
      }
    }
  }

  async getDetail(lookup: { id: Id } | { number: number }): Promise<AdrDetail | null> {
    const rows = await this.all();
    const row = "id" in lookup ? (rows.find((r) => r.id === lookup.id) ?? null) : this.byNumber(rows, lookup.number);
    if (!row) return null;

    const { data } = row;
    const older = rows.find((r) => r.id === data.supersedes);
    return {
      id: row.id,
      number: data.number,
      title: data.title,
      context: data.context,
      decision: data.decision,
      consequences: data.consequences,
      alternatives: data.alternatives,
      status: data.status,
      supersedes_id: data.supersedes,
      tags: data.tags,
      source: data.source,
      archived: data.archived,
      decided_at: data.decided_at,
      created_at: data.created_at,
      updated_at: data.updated_at,
      supersedes: older ? { id: older.id, number: older.data.number, title: older.data.title, status: older.data.status } : null,
      superseded_by: rows
        .filter((r) => r.data.supersedes === row.id)
        .map((r) => ({ id: r.id, number: r.data.number, title: r.data.title })),
      mentioned_entities: entityRefs(data.entities),
    };
  }

  async list(filter: AdrListFilter): Promise<AdrSummary[]> {
    return (await this.all())
      .filter(
        ({ data }) =>
          !data.archived &&
          (filter.status === undefined || data.status === filter.status) &&
          (filter.tag === undefined || data.tags.includes(filter.tag)) &&
          (filter.source === undefined || data.source === filter.source)
      )
      .sort((a, b) => b.data.number - a.data.number || newest(a.data.decided_at, b.data.decided_at))
      .slice(0, filter.limit)
      .map(({ id, data }) => ({
        id,
        number: data.number,
        title: data.title,
        decision: data.decision,
        status: data.status,
        tags: data.tags,
        source: data.source,
        supersedes_id: data.supersedes,
        decided_at: data.decided_at,
      }));
  }

  async search(vector: Vector, filter: AdrSearchFilter): Promise<AdrHit[]> {
    const rows = (await this.all()).filter(
      ({ data }) =>
        !data.archived &&
        (filter.status === undefined || data.status === filter.status) &&
        (!filter.tags?.length || filter.tags.some((tag) => data.tags.includes(tag)))
    );
    // The same text save_adr embeds for a global record, so scores compare.
    const ranked = await this.files.rank(rows, ({ data }) => `${data.title}\n${data.context}\n${data.decision}`, vector, filter.limit);
    return ranked.map(({ row, score }) => ({
      id: row.id,
      number: row.data.number,
      title: row.data.title,
      context: row.data.context,
      decision: row.data.decision,
      consequences: row.data.consequences,
      alternatives: row.data.alternatives,
      status: row.data.status,
      tags: row.data.tags,
      score,
    }));
  }

  listAll = unsupported("adrs.listAll");
  hashIndex = unsupported("adrs.hashIndex");
}

/** Entities are not records of their own here: each record just lists the names it concerns. */
class ProjectEntityStore implements EntityStore {
  constructor(private readonly files: ProjectFiles) {}

  async resolveRefs(names: string[] | undefined): Promise<Id[]> {
    return [...new Set((names ?? []).map((name) => name.trim()).filter(Boolean))];
  }

  async detail(lookup: EntityLookup): Promise<EntityDetail | null> {
    if ("id" in lookup && !lookup.id.startsWith(ENTITY_PREFIX)) return null;
    const name = "id" in lookup ? lookup.id.slice(ENTITY_PREFIX.length) : lookup.name;
    const about = <T extends { data: { entities: string[] } }>(rows: T[]): T[] => rows.filter((row) => row.data.entities.includes(name));

    const memories = about(await this.files.loadAll("memory")).filter((row) => row.data.status === "active");
    const skills = about(await this.files.loadAll("skill")).filter((row) => row.data.status === "active");
    const adrs = about(await this.files.loadAll("adr")).filter((row) => !row.data.archived);
    if (memories.length + skills.length + adrs.length === 0) return null;

    return {
      id: `${ENTITY_PREFIX}${name}`,
      name,
      entity_type: "concept",
      attributes: {},
      created_at: [...memories, ...skills, ...adrs].map((row) => row.data.created_at).sort()[0],
      mentioning_memories: memories.map((row) => ({ id: row.id, content: row.data.content })),
      mentioning_episodes: [],
      mentioning_skills: skills.map((row) => ({ id: row.id, name: row.data.name })),
      mentioning_adrs: adrs.map((row) => ({ id: row.id, number: row.data.number, title: row.data.title })),
      related_entities: [],
    };
  }

  /** Every name the live records concern. */
  async list(filter: EntityListFilter): Promise<EntityListing[]> {
    // Files carry names only, so every project entity is a "concept".
    if (filter.entity_type !== undefined && filter.entity_type !== "concept") return [];

    const records = [
      ...(await this.files.loadAll("memory")).filter((row) => row.data.status === "active"),
      ...(await this.files.loadAll("skill")).filter((row) => row.data.status === "active"),
      ...(await this.files.loadAll("adr")).filter((row) => !row.data.archived),
    ];
    return [...new Set(records.flatMap((row) => row.data.entities))]
      .sort((a, b) => a.localeCompare(b))
      .slice(0, filter.limit)
      .map((name) => ({ id: `${ENTITY_PREFIX}${name}`, name, entity_type: "concept" }));
  }

  create = unsupported("entities.create");
  update = unsupported("entities.update");
  get = unsupported("entities.get");
  listAll = unsupported("entities.listAll");
  identityIndex = unsupported("entities.identityIndex");
}

class ProjectGraphStore implements GraphStore {
  constructor(private readonly files: ProjectFiles) {}

  /** `names` are what `entities.resolveRefs` returned, i.e. the entity names themselves. */
  private async setMentions(fromId: Id, next: (current: string[]) => string[]): Promise<void> {
    const kind = parseProjectId(fromId)?.kind;
    if (!kind) throw new Error(`"${fromId}" is not a project record id`);
    await this.files.change(kind, fromId, (data) => void (data.entities = next(data.entities)));
  }

  async addMentions(fromId: Id, names: Id[]): Promise<void> {
    if (names.length === 0) return;
    await this.setMentions(fromId, (current) => [...new Set([...current, ...names])]);
  }

  replaceMentions(fromId: Id, names: Id[]): Promise<void> {
    return this.setMentions(fromId, () => names);
  }

  async mentionedBy(fromId: Id): Promise<EntityRef[]> {
    const kind = parseProjectId(fromId)?.kind;
    const row = kind ? await this.files.load(kind, fromId) : null;
    return row ? entityRefs([...row.data.entities].sort((a, b) => a.localeCompare(b))) : [];
  }

  relate = unsupported("graph.relate");
  listMentions = unsupported("graph.listMentions");
  listRelations = unsupported("graph.listRelations");
}

export function createProjectStore(options: ProjectStoreOptions): LibraryStore {
  const files = new ProjectFiles(options);
  const store: LibraryStore = {
    libraryId: options.libraryId,
    memories: new ProjectMemoryStore(files),
    skills: new ProjectSkillStore(files),
    adrs: new ProjectAdrStore(files),
    entities: new ProjectEntityStore(files),
    graph: new ProjectGraphStore(files),
    episodes: {
      create: unsupported("episodes.create"),
      update: unsupported("episodes.update"),
      list: unsupported("episodes.list"),
      getById: unsupported("episodes.getById"),
      listAll: unsupported("episodes.listAll"),
      hashIndex: unsupported("episodes.hashIndex"),
    },
    bulk: { deleteAll: unsupported("bulk.deleteAll") },
    // Not atomic. Only import needs that, and import never targets a project.
    transaction: (fn) => fn(store),
  };
  return store;
}
