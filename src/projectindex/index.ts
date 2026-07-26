/**
 * `src/projectindex/` — a token-cheap map of the user's projects.
 *
 * Entry points:
 *   - `ProjectIndexer` — the service (scan + cache + digest)
 *   - `ProjectIndexService` — the port core depends on
 *   - `buildDigest` / `filterProjects` — rendering and per-contact visibility
 */
export { ProjectIndexer, DEFAULT_INDEX_TTL_MS, type ProjectIndexerOptions } from './ProjectIndexer.js';
export { buildDigest, filterProjects, isUnderRoot, type DigestOptions } from './digest.js';
export { scanRoot, scanRoots, describeProject, IGNORED_DIRS, type ScanOptions } from './scan.js';
export { defaultIndexPath, readIndexCache, writeIndexCache } from './cache.js';
export { readGitInfo, redactRemote } from './git.js';
export { detectStack, looksLikeProject } from './stack.js';
export {
  emptyIndex,
  PROJECT_INDEX_VERSION,
  type GitInfo,
  type ProjectEntry,
  type ProjectIndex,
  type ProjectIndexService,
} from './types.js';
