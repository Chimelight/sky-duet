import type { SavedProjectMeta, SkyDuetProject } from "../types";

export interface SongGroup {
  songId: string;
  songTitle: string;
  artist?: string;
  favorite: boolean;
  updatedAtMs: number;
  arrangements: SavedProjectMeta[];
}

export function getEffectiveMetaSongId(meta: SavedProjectMeta): string {
  const trimmed = meta.songId?.trim();
  return trimmed ? trimmed : meta.id;
}

export function getEffectiveMetaSongTitle(meta: SavedProjectMeta): string {
  const trimmed = meta.songTitle?.trim();
  return trimmed ? trimmed : meta.title;
}

/**
 * Aggregates flat `SavedProjectMeta` entries into per-song cards sorted by
 * song-level favorite (starred if ANY arrangement is starred), then most recent update.
 */
export function groupProjectsBySong(projects: SavedProjectMeta[]): SongGroup[] {
  const bySong = new Map<string, SavedProjectMeta[]>();
  for (const item of projects) {
    const sid = getEffectiveMetaSongId(item);
    const list = bySong.get(sid);
    if (list) {
      list.push(item);
    } else {
      bySong.set(sid, [item]);
    }
  }

  const groups: SongGroup[] = [];
  for (const [songId, list] of bySong.entries()) {
    const sortedArrangements = [...list].sort((a, b) => {
      if (b.updatedAtMs !== a.updatedAtMs) {
        return b.updatedAtMs - a.updatedAtMs;
      }
      return a.id.localeCompare(b.id);
    });
    const primary = sortedArrangements[0];
    const artist = sortedArrangements
      .map((a) => a.artist?.trim())
      .find((a): a is string => Boolean(a));
    groups.push({
      songId,
      songTitle: getEffectiveMetaSongTitle(primary),
      artist,
      favorite: sortedArrangements.some((a) => a.favorite),
      updatedAtMs: Math.max(...sortedArrangements.map((a) => a.updatedAtMs)),
      arrangements: sortedArrangements,
    });
  }

  groups.sort((a, b) => {
    if (a.favorite !== b.favorite) return a.favorite ? -1 : 1;
    if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
    return a.songId.localeCompare(b.songId);
  });

  return groups;
}

/**
 * Resolves the canonical `songId` of the active project using saved library metadata first,
 * falling back to `project.meta.songId` or `activeProjectId`.
 */
export function resolveActiveSongId(
  savedProjects: SavedProjectMeta[],
  activeProjectId: string | null | undefined,
  project: SkyDuetProject | null | undefined
): string | null {
  if (activeProjectId) {
    const saved = savedProjects.find((p) => p.id === activeProjectId);
    if (saved) {
      return getEffectiveMetaSongId(saved);
    }
  }
  const metaSongId = project?.meta.songId?.trim();
  if (metaSongId) {
    return metaSongId;
  }
  return activeProjectId ?? null;
}

/**
 * Returns all arrangements sharing the active project's `songId`, sorted deterministically.
 */
export function getSiblingArrangements(
  savedProjects: SavedProjectMeta[],
  activeProjectId: string | null | undefined,
  project: SkyDuetProject | null | undefined
): SavedProjectMeta[] {
  const songId = resolveActiveSongId(savedProjects, activeProjectId, project);
  if (!songId) return [];
  return savedProjects
    .filter((p) => getEffectiveMetaSongId(p) === songId)
    .sort((a, b) => {
      if (b.updatedAtMs !== a.updatedAtMs) {
        return b.updatedAtMs - a.updatedAtMs;
      }
      return a.id.localeCompare(b.id);
    });
}
