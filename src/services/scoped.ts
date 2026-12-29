/**
 * One read-only `LibraryStore` over a project's records and the global library.
 *
 * Which of the two are passed in is what `search-scope` means; either may be
 * absent. Read tools use this exactly as they would a single library, and ids
 * say which side a record came from. It cannot write: writes go to one side,
 * chosen by the caller.
 */
import { isProjectId } from "../db/project/layout.js";
import { unsupported } from "../db/project/unsupported.js";
import type { EntityDetail, EntityLookup } from "../interfaces/entities.interface.js";
import type { LibraryStore } from "../interfaces/store.interface.js";

export interface Sides {
  libraryId: string;
  project?: LibraryStore;
  global?: LibraryStore;
}

export function combineStores({ libraryId, project, global }: Sides): LibraryStore {
  /** Project first, so that on a tie the project's record leads. */
  const sides = [project, global].filter((side): side is LibraryStore => side !== undefined);

  const gather = async <T>(read: (side: LibraryStore) => Promise<T[]>): Promise<T[]> =>
    (await Promise.all(sides.map(read))).flat();

  const sideOf = (id: string): LibraryStore | undefined => (isProjectId(id) ? project : global);

  const byScore = <T extends { score: number }>(rows: T[], limit: number): T[] =>
    rows.sort((a, b) => b.score - a.score).slice(0, limit);

  /** Ordering only applies across sides: one side alone already comes back sorted. */
  const merged = <T>(rows: T[], when: (row: T) => string, limit: number): T[] =>
    (sides.length > 1 ? rows.sort((a, b) => Date.parse(when(b)) - Date.parse(when(a))) : rows).slice(0, limit);

  async function entityDetail(lookup: EntityLookup): Promise<EntityDetail | null> {
    const own = "id" in lookup ? await sideOf(lookup.id)?.entities.detail(lookup) : await global?.entities.detail(lookup);
    const name = own?.name ?? ("name" in lookup ? lookup.name : undefined);

    // The same entity name on the other side is the same thing.
    const fromProject = project && (await project.entities.detail(name === undefined ? lookup : { name }));
    const fromGlobal = own && !own.id.startsWith("project:") ? own : name === undefined ? null : await global?.entities.detail({ name });

    if (!fromProject) return fromGlobal ?? null;
    if (!fromGlobal) return fromProject;
    return {
      ...fromGlobal,
      mentioning_memories: [...fromProject.mentioning_memories, ...fromGlobal.mentioning_memories],
      mentioning_skills: [...fromProject.mentioning_skills, ...fromGlobal.mentioning_skills],
      mentioning_adrs: [...fromProject.mentioning_adrs, ...fromGlobal.mentioning_adrs],
    };
  }

  const store: LibraryStore = {
    libraryId,
    memories: {
      search: async (vector, filter) => byScore(await gather((s) => s.memories.search(vector, filter)), filter.limit),
      list: async (filter) => merged(await gather((s) => s.memories.list(filter)), (row) => row.created_at, filter.limit),
      getById: async (id) => (await sideOf(id)?.memories.getById(id)) ?? null,
      create: unsupported("memories.create"),
      update: unsupported("memories.update"),
      archive: unsupported("memories.archive"),
      remove: unsupported("memories.remove"),
      listAll: unsupported("memories.listAll"),
      hashIndex: unsupported("memories.hashIndex"),
    },
    skills: {
      search: async (vector, filter) => byScore(await gather((s) => s.skills.search(vector, filter)), filter.limit),
      list: async (filter) => merged(await gather((s) => s.skills.list(filter)), (row) => row.created_at, filter.limit),
      // Concatenated, not re-sorted: the first hit is the project's when there is one.
      findByName: (name, opts) => gather((s) => s.skills.findByName(name, opts)),
      getById: async (id) => (await sideOf(id)?.skills.getById(id)) ?? null,
      getForArchive: unsupported("skills.getForArchive"),
      create: unsupported("skills.create"),
      update: unsupported("skills.update"),
      archive: unsupported("skills.archive"),
      remove: unsupported("skills.remove"),
      listAll: unsupported("skills.listAll"),
      hashIndex: unsupported("skills.hashIndex"),
    },
    adrs: {
      search: async (vector, filter) => byScore(await gather((s) => s.adrs.search(vector, filter)), filter.limit),
      list: async (filter) => merged(await gather((s) => s.adrs.list(filter)), (row) => row.decided_at, filter.limit),
      getDetail: async (lookup) => {
        if ("id" in lookup) return (await sideOf(lookup.id)?.adrs.getDetail(lookup)) ?? null;
        // Numbers are per sequence, so the project's ADR-0001 shadows the global one.
        for (const side of sides) {
          const detail = await side.adrs.getDetail(lookup);
          if (detail) return detail;
        }
        return null;
      },
      nextNumber: unsupported("adrs.nextNumber"),
      resolveRef: unsupported("adrs.resolveRef"),
      create: unsupported("adrs.create"),
      update: unsupported("adrs.update"),
      archive: unsupported("adrs.archive"),
      remove: unsupported("adrs.remove"),
      setSupersedes: unsupported("adrs.setSupersedes"),
      clearSupersedesPointingAt: unsupported("adrs.clearSupersedesPointingAt"),
      listAll: unsupported("adrs.listAll"),
      hashIndex: unsupported("adrs.hashIndex"),
    },
    entities: {
      detail: entityDetail,
      // The same name on both sides is one entity; the global record knows its type.
      list: async (filter) => {
        const byName = new Map((await gather((s) => s.entities.list(filter))).map((row) => [row.name, row]));
        const rows = [...byName.values()];
        return (sides.length > 1 ? rows.sort((a, b) => a.name.localeCompare(b.name)) : rows).slice(0, filter.limit);
      },
      resolveRefs: unsupported("entities.resolveRefs"),
      create: unsupported("entities.create"),
      update: unsupported("entities.update"),
      get: unsupported("entities.get"),
      listAll: unsupported("entities.listAll"),
      identityIndex: unsupported("entities.identityIndex"),
    },
    episodes: {
      create: unsupported("episodes.create"),
      update: unsupported("episodes.update"),
      list: async (filter) => (global ? global.episodes.list(filter) : []),
      getById: async (id) => (await global?.episodes.getById(id)) ?? null,
      listAll: unsupported("episodes.listAll"),
      hashIndex: unsupported("episodes.hashIndex"),
    },
    graph: {
      addMentions: unsupported("graph.addMentions"),
      replaceMentions: unsupported("graph.replaceMentions"),
      relate: unsupported("graph.relate"),
      mentionedBy: async (id) => (await sideOf(id)?.graph.mentionedBy(id)) ?? [],
      listMentions: unsupported("graph.listMentions"),
      listRelations: unsupported("graph.listRelations"),
    },
    bulk: { deleteAll: unsupported("bulk.deleteAll") },
    transaction: unsupported("transaction"),
  };
  return store;
}
