import fs from 'node:fs/promises';
import path from 'node:path';

import type { Logger } from '../util/logger.js';
import { readGitInfo } from './git.js';
import { detectStack, looksLikeProject } from './stack.js';
import type { ProjectEntry } from './types.js';

/**
 * The scanner.
 *
 * Hard requirement: **it must never take the daemon down.** It runs against the
 * user's real home directory, which contains unreadable dirs, 100k-entry caches,
 * symlink loops, dead network mounts and repos without git. So every filesystem
 * call is individually guarded, every listing is capped, and every realpath is
 * remembered so a symlink cycle terminates.
 *
 * Depth is deliberately **one level**: roots are "where I keep my projects", so
 * a project is the root itself or one of its immediate children. Going deeper
 * costs seconds and buys noise.
 */

/** Never treated as a project and never listed in a tree. */
export const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  'dist',
  'build',
  'out',
  'target',
  'vendor',
  'venv',
  '.venv',
  'env',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.gradle',
  '.dart_tool',
  '.idea',
  '.vscode',
  '.cache',
  'coverage',
  'Pods',
  '.terraform',
  '.Trash',
]);

const README_RE = /^readme(\.md|\.markdown|\.txt|\.rst)?$/i;

export interface ScanOptions {
  logger?: Logger;
  now?: () => number;
  /** Max projects reported per root. */
  maxProjectsPerRoot?: number;
  /** Max directory entries examined per directory (huge-dir guard). */
  maxEntriesPerDir?: number;
  /** Max entries kept in a project's shallow tree. */
  maxTreeEntries?: number;
  /** Max README lines kept. */
  readmeLines?: number;
  /** Max README characters kept. */
  readmeChars?: number;
  /** Shared across roots so the same real directory is never scanned twice. */
  visited?: Set<string>;
}

const DEFAULTS = {
  maxProjectsPerRoot: 60,
  maxEntriesPerDir: 500,
  maxTreeEntries: 14,
  readmeLines: 40,
  readmeChars: 1200,
} as const;

export interface Listing {
  names: string[];
  dirs: string[];
  /** True when the directory had more entries than `maxEntriesPerDir`. */
  truncated: boolean;
}

async function listDir(dir: string, limit: number, logger?: Logger): Promise<Listing | undefined> {
  try {
    const dirents = await fs.readdir(dir, { withFileTypes: true });
    const names: string[] = [];
    const dirs: string[] = [];
    const truncated = dirents.length > limit;
    for (const dirent of dirents.slice(0, limit)) {
      names.push(dirent.name);
      if (dirent.isDirectory()) {
        dirs.push(dirent.name);
      } else if (dirent.isSymbolicLink()) {
        // Resolve only far enough to know whether it is a directory.
        try {
          const stat = await fs.stat(path.join(dir, dirent.name));
          if (stat.isDirectory()) dirs.push(dirent.name);
        } catch {
          // dangling symlink — ignore
        }
      }
    }
    return { names, dirs, truncated };
  } catch (err) {
    logger?.debug({ err, dir }, 'project index: directory not readable');
    return undefined;
  }
}

async function readReadme(
  dir: string,
  names: readonly string[],
  maxLines: number,
  maxChars: number,
): Promise<string | undefined> {
  const file = names.find((n) => README_RE.test(n));
  if (!file) return undefined;
  try {
    const full = path.join(dir, file);
    const stat = await fs.stat(full);
    if (!stat.isFile() || stat.size > 1024 * 1024) return undefined;
    const text = await fs.readFile(full, 'utf8');
    const kept = text.split('\n').slice(0, maxLines).join('\n').trim();
    return kept.length > maxChars ? `${kept.slice(0, maxChars).trimEnd()}…` : kept;
  } catch {
    return undefined;
  }
}

/** First prose line of a README: skips headings, badges, blank lines and HTML. */
export function readmeSummary(readme: string | undefined): string | undefined {
  if (!readme) return undefined;
  for (const raw of readme.split('\n')) {
    const line = raw.trim();
    if (line === '') continue;
    if (line.startsWith('#') || line.startsWith('<') || line.startsWith('---')) continue;
    if (line.startsWith('[!') || line.startsWith('![')) continue;
    if (line.startsWith('>')) continue;
    const cleaned = line.replace(/^[*_`]+|[*_`]+$/g, '').trim();
    if (cleaned.length < 3) continue;
    return cleaned.length > 160 ? `${cleaned.slice(0, 157)}…` : cleaned;
  }
  return undefined;
}

function buildTree(listing: Listing, limit: number): string[] {
  const dirs = new Set(listing.dirs);
  const kept = listing.names
    .filter((n) => !IGNORED_DIRS.has(n))
    .filter((n) => n !== '.DS_Store')
    .sort((a, b) => {
      const ad = dirs.has(a) ? 0 : 1;
      const bd = dirs.has(b) ? 0 : 1;
      return ad !== bd ? ad - bd : a.localeCompare(b);
    });
  const shown = kept.slice(0, limit).map((n) => (dirs.has(n) ? `${n}/` : n));
  const hidden = kept.length - shown.length + (listing.truncated ? 1 : 0);
  if (hidden > 0) shown.push(listing.truncated ? '…' : `+${hidden} more`);
  return shown;
}

/** Build one `ProjectEntry`. Assumes `listing` is already the directory's listing. */
export async function describeProject(
  dir: string,
  root: string,
  listing: Listing,
  opts: ScanOptions = {},
): Promise<ProjectEntry> {
  const now = opts.now ?? Date.now;
  const readme = await readReadme(
    dir,
    listing.names,
    opts.readmeLines ?? DEFAULTS.readmeLines,
    opts.readmeChars ?? DEFAULTS.readmeChars,
  );
  const facts = await detectStack(dir, listing.names);
  const git = listing.names.includes('.git') ? await readGitInfo(dir) : undefined;
  const summary = facts.summary ?? readmeSummary(readme);
  const base = path.basename(dir);
  // Prefer the directory name: it is what the human says out loud. Fall back to
  // the manifest name only when the directory name is meaningless.
  const name = base === '' || base === '.' ? (facts.name ?? dir) : base;

  // Recency fallback for a project with no commits (ADR-034). Never fatal: an
  // unreadable mtime just means this project sorts by name instead.
  let modifiedAt: number | undefined;
  try {
    modifiedAt = (await fs.stat(dir)).mtimeMs;
  } catch {
    modifiedAt = undefined;
  }

  return {
    name,
    path: dir,
    root,
    ...(summary ? { summary } : {}),
    ...(readme ? { readme } : {}),
    stack: facts.stack,
    ...(git && Object.keys(git).length > 0 ? { git } : {}),
    tree: buildTree(listing, opts.maxTreeEntries ?? DEFAULTS.maxTreeEntries),
    ...(modifiedAt !== undefined ? { modifiedAt } : {}),
    scannedAt: now(),
  };
}

/** Scan one configured root, one level deep. Never throws. */
export async function scanRoot(root: string, opts: ScanOptions = {}): Promise<ProjectEntry[]> {
  const logger = opts.logger;
  const visited = opts.visited ?? new Set<string>();
  const maxEntries = opts.maxEntriesPerDir ?? DEFAULTS.maxEntriesPerDir;
  const maxProjects = opts.maxProjectsPerRoot ?? DEFAULTS.maxProjectsPerRoot;

  let real: string;
  try {
    real = await fs.realpath(root);
  } catch (err) {
    logger?.warn({ err, root }, 'project index: root is not readable');
    return [];
  }

  const listing = await listDir(real, maxEntries, logger);
  if (!listing) return [];

  const projects: ProjectEntry[] = [];

  // The root itself may be the project (roots: ["/home/me/dsa"]).
  if (!visited.has(real) && looksLikeProject(listing.names)) {
    visited.add(real);
    projects.push(await describeProject(real, root, listing, opts));
  }

  for (const name of listing.dirs) {
    if (projects.length >= maxProjects) break;
    if (IGNORED_DIRS.has(name) || name.startsWith('.')) continue;

    const child = path.join(real, name);
    let childReal: string;
    try {
      childReal = await fs.realpath(child);
    } catch {
      continue; // dangling symlink or vanished between readdir and now
    }
    // Symlink-loop and duplicate guard: one real directory, one entry.
    if (visited.has(childReal)) continue;
    if (childReal !== child && (childReal === real || real.startsWith(`${childReal}${path.sep}`))) {
      continue; // symlink pointing at an ancestor
    }

    const childListing = await listDir(childReal, maxEntries, logger);
    if (!childListing) continue;
    if (!looksLikeProject(childListing.names)) continue;

    visited.add(childReal);
    try {
      projects.push(await describeProject(child, root, childListing, opts));
    } catch (err) {
      logger?.debug({ err, dir: child }, 'project index: could not describe project');
    }
  }

  return projects;
}

/** Scan every root, sharing the visited set so overlapping roots do not duplicate. */
export async function scanRoots(roots: readonly string[], opts: ScanOptions = {}): Promise<ProjectEntry[]> {
  const visited = opts.visited ?? new Set<string>();
  const out: ProjectEntry[] = [];
  for (const root of roots) {
    try {
      out.push(...(await scanRoot(root, { ...opts, visited })));
    } catch (err) {
      opts.logger?.warn({ err, root }, 'project index: root scan failed');
    }
  }
  out.sort((a, b) => a.path.localeCompare(b.path));
  return out;
}
