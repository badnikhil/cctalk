/**
 * The project index.
 *
 * The problem it solves, in the user's words: Claude "shouldn't have to read
 * every single line of code" to answer "what did I change in the tracker app
 * yesterday?". Without a map, a cold session spends its first turns (and the
 * user's money, and 40 seconds of chat silence) running `ls` and `cat README`
 * just to work out which directory the question is about.
 *
 * So: scan the contact's roots once, cache the result, and prepend a **compact
 * digest** to the system prompt. It is a table of contents, not the book —
 * every field here has to justify the tokens it costs on *every* request.
 */

export interface GitInfo {
  branch?: string;
  /** Origin URL with any embedded credentials stripped. */
  remote?: string;
  /** Unix ms of the last commit, read from `.git/logs/HEAD`. */
  lastCommitAt?: number;
  /** First line of the last commit message. */
  lastCommitSubject?: string;
}

export interface ProjectEntry {
  /** Directory basename, or `package.json`'s name when it differs usefully. */
  name: string;
  /** Absolute path. */
  path: string;
  /** The configured root this project was found under. */
  root: string;
  /** One-line description (package.json description, or the README's first prose line). */
  summary?: string;
  /** First ~40 lines of the README, trimmed. */
  readme?: string;
  /** Detected stack labels, e.g. ['node', 'typescript', 'react']. */
  stack: string[];
  git?: GitInfo;
  /** Shallow top-level listing; directories carry a trailing '/'. */
  tree: string[];
  /**
   * Directory mtime, Unix ms.
   *
   * The recency fallback for projects with no commit date. A brand-new repo with
   * nothing committed yet, or a directory that is not a repo at all, has no
   * `git.lastCommitAt` — and sorting those to the bottom buries exactly the
   * project someone is working on right now. See ADR-034.
   */
  modifiedAt?: number;
  /** Unix ms when this entry was scanned. */
  scannedAt: number;
}

export interface ProjectIndex {
  version: number;
  /** Unix ms. */
  generatedAt: number;
  /** The roots this index covers. A root outside this list is not indexed. */
  roots: string[];
  projects: ProjectEntry[];
}

export const PROJECT_INDEX_VERSION = 1;

export function emptyIndex(roots: string[] = [], now = Date.now()): ProjectIndex {
  return { version: PROJECT_INDEX_VERSION, generatedAt: now, roots: [...roots], projects: [] };
}

/**
 * The port core depends on. `ProjectIndexer` is the implementation; a test or a
 * future SQLite/embedding-backed index can substitute anything with this shape.
 *
 * **No method here may ever reject.** The index is an optimisation; a broken
 * disk, a symlink loop or a permission error must degrade the answer, never take
 * the daemon down.
 */
export interface ProjectIndexService {
  /** Current index, scanning if the cache is missing or stale. */
  get(opts?: { force?: boolean }): Promise<ProjectIndex>;
  /** Force a rescan and rewrite the cache (`/reindex`). */
  refresh(): Promise<ProjectIndex>;
  /** Projects visible from `roots` (prefix-filtered). */
  projectsFor(roots: string[]): Promise<ProjectEntry[]>;
  /** Compact system-prompt digest for `roots`. Empty string when there is nothing to say. */
  digestFor(roots: string[]): Promise<string>;
  /** Age of the current index in ms, or `undefined` when there is none. */
  ageMs(): Promise<number | undefined>;
}
