import type { Logger } from '../util/logger.js';
import { defaultIndexPath, readIndexCache, writeIndexCache } from './cache.js';
import { buildDigest, filterProjects, type DigestOptions } from './digest.js';
import { scanRoots, type ScanOptions } from './scan.js';
import {
  emptyIndex,
  PROJECT_INDEX_VERSION,
  type ProjectEntry,
  type ProjectIndex,
  type ProjectIndexService,
} from './types.js';

/**
 * `ProjectIndexService` implementation.
 *
 * Design notes:
 *
 * - **One index, filtered per contact.** The indexer covers the union of every
 *   configured root; `digestFor(roots)` filters. Scanning per contact would
 *   rescan the same directories once per person for no benefit, and per-contact
 *   caches would each expire separately.
 * - **Single-flight.** Five messages arriving at once share one scan; without
 *   this, a cold start walks the disk five times in parallel.
 * - **Never rejects.** Every public method resolves, worst case to an empty
 *   index. The index is an optimisation; the bot must answer without it.
 */

export const DEFAULT_INDEX_TTL_MS = 6 * 60 * 60 * 1000;

export interface ProjectIndexerOptions {
  /** Union of every configured contact root. */
  roots: string[];
  cachePath?: string;
  /** How long a cached index is considered current. Default 6 h. */
  ttlMs?: number;
  logger?: Logger;
  now?: () => number;
  scan?: ScanOptions;
  digest?: DigestOptions;
  /** Injectable scanner, for tests. */
  scanner?: (roots: readonly string[], opts: ScanOptions) => Promise<ProjectEntry[]>;
}

function sameRoots(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const left = [...a].sort();
  const right = [...b].sort();
  return left.every((value, i) => value === right[i]);
}

export class ProjectIndexer implements ProjectIndexService {
  readonly #roots: string[];
  readonly #cachePath: string;
  readonly #ttlMs: number;
  readonly #logger: Logger | undefined;
  readonly #now: () => number;
  readonly #scanOptions: ScanOptions;
  readonly #digestOptions: DigestOptions;
  readonly #scanner: (roots: readonly string[], opts: ScanOptions) => Promise<ProjectEntry[]>;

  #index: ProjectIndex | undefined;
  #cacheChecked = false;
  #inflight: Promise<ProjectIndex> | null = null;

  constructor(opts: ProjectIndexerOptions) {
    this.#roots = [...new Set(opts.roots)];
    this.#cachePath = opts.cachePath ?? defaultIndexPath();
    this.#ttlMs = opts.ttlMs ?? DEFAULT_INDEX_TTL_MS;
    this.#logger = opts.logger;
    this.#now = opts.now ?? (() => Date.now());
    this.#scanOptions = { ...opts.scan, ...(opts.logger ? { logger: opts.logger } : {}) };
    this.#digestOptions = opts.digest ?? {};
    this.#scanner = opts.scanner ?? scanRoots;
  }

  get roots(): string[] {
    return [...this.#roots];
  }

  #fresh(index: ProjectIndex | undefined): index is ProjectIndex {
    if (!index) return false;
    if (!sameRoots(index.roots, this.#roots)) return false;
    return this.#now() - index.generatedAt < this.#ttlMs;
  }

  async get(opts: { force?: boolean } = {}): Promise<ProjectIndex> {
    if (!opts.force && this.#fresh(this.#index)) return this.#index;

    if (!opts.force && !this.#cacheChecked) {
      this.#cacheChecked = true;
      const cached = await readIndexCache(this.#cachePath, this.#logger);
      if (this.#fresh(cached)) {
        this.#index = cached;
        return cached;
      }
    }

    return this.refresh();
  }

  /** Force a rescan. Concurrent callers share the single in-flight scan. */
  async refresh(): Promise<ProjectIndex> {
    if (this.#inflight) return this.#inflight;

    const run = (async (): Promise<ProjectIndex> => {
      const startedAt = this.#now();
      try {
        const projects = await this.#scanner(this.#roots, this.#scanOptions);
        const index: ProjectIndex = {
          version: PROJECT_INDEX_VERSION,
          generatedAt: this.#now(),
          roots: [...this.#roots],
          projects,
        };
        this.#index = index;
        this.#cacheChecked = true;
        await writeIndexCache(this.#cachePath, index, this.#logger);
        this.#logger?.info(
          { projects: projects.length, roots: this.#roots.length, ms: this.#now() - startedAt },
          'project index rebuilt',
        );
        return index;
      } catch (err) {
        this.#logger?.warn({ err }, 'project index scan failed; continuing without it');
        return this.#index ?? emptyIndex(this.#roots, this.#now());
      } finally {
        this.#inflight = null;
      }
    })();

    this.#inflight = run;
    return run;
  }

  async projectsFor(roots: string[]): Promise<ProjectEntry[]> {
    const index = await this.get();
    return filterProjects(index.projects, roots);
  }

  async digestFor(roots: string[]): Promise<string> {
    try {
      const index = await this.get();
      return buildDigest(index.projects, roots, { now: this.#now, ...this.#digestOptions });
    } catch (err) {
      this.#logger?.warn({ err }, 'project index digest failed; continuing without it');
      return '';
    }
  }

  async ageMs(): Promise<number | undefined> {
    if (!this.#index && !this.#cacheChecked) {
      this.#cacheChecked = true;
      const cached = await readIndexCache(this.#cachePath, this.#logger);
      if (cached) this.#index = cached;
    }
    if (!this.#index) return undefined;
    return Math.max(0, this.#now() - this.#index.generatedAt);
  }
}
