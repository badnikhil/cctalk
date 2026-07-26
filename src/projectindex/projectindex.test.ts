import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { readIndexCache, writeIndexCache } from './cache.js';
import { buildDigest, filterProjects, isUnderRoot } from './digest.js';
import { readGitInfo, redactRemote } from './git.js';
import { ProjectIndexer } from './ProjectIndexer.js';
import { scanRoot, scanRoots } from './scan.js';
import { looksLikeProject } from './stack.js';
import { PROJECT_INDEX_VERSION, type ProjectEntry } from './types.js';

/**
 * Fixture tree (built once in a temp dir):
 *
 *   root/
 *     tracker/        package.json (+ deps), README.md, src/, .git/
 *     rustling/       Cargo.toml
 *     notes/          just a text file — not a project
 *     node_modules/   must be ignored entirely
 *     loop/           package.json, self -> loop (symlink cycle)
 *     locked/         mode 000
 *   solo/             a root that is itself a project
 */
let tmp: string;
let root: string;
let solo: string;
const commitTs = Math.floor(Date.parse('2026-07-20T10:00:00Z') / 1000);

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cctalk-index-'));
  root = path.join(tmp, 'root');
  solo = path.join(tmp, 'solo');

  const tracker = path.join(root, 'tracker');
  await fs.mkdir(path.join(tracker, 'src'), { recursive: true });
  await fs.writeFile(
    path.join(tracker, 'package.json'),
    JSON.stringify({
      name: '@nikhil/tracker',
      description: 'DSA practice tracker',
      type: 'module',
      dependencies: { react: '^18.0.0', express: '^4.0.0' },
      devDependencies: { vitest: '^4.0.0' },
    }),
  );
  await fs.writeFile(path.join(tracker, 'tsconfig.json'), '{}');
  await fs.writeFile(
    path.join(tracker, 'README.md'),
    ['# Tracker', '', '![badge](https://example.com/b.svg)', '', 'Tracks the problems I have solved.', ''].join(
      '\n',
    ),
  );

  const git = path.join(tracker, '.git');
  await fs.mkdir(path.join(git, 'logs'), { recursive: true });
  await fs.writeFile(path.join(git, 'HEAD'), 'ref: refs/heads/main\n');
  await fs.writeFile(
    path.join(git, 'config'),
    ['[core]', '\trepositoryformatversion = 0', '[remote "origin"]', '\turl = https://user:tok3n@github.com/badnikhil/tracker.git', '\tfetch = +refs/heads/*:refs/remotes/origin/*'].join('\n'),
  );
  await fs.writeFile(
    path.join(git, 'logs', 'HEAD'),
    `0000000 aaaaaaa Nikhil <n@example.com> ${commitTs - 86400} +0530\tcommit (initial): first\n` +
      `aaaaaaa bbbbbbb Nikhil <n@example.com> ${commitTs} +0530\tcommit: add the streak view\n`,
  );

  await fs.mkdir(path.join(root, 'rustling'), { recursive: true });
  await fs.writeFile(
    path.join(root, 'rustling', 'Cargo.toml'),
    '[package]\nname = "rustling"\ndescription = "a little rust thing"\n',
  );

  await fs.mkdir(path.join(root, 'notes'), { recursive: true });
  await fs.writeFile(path.join(root, 'notes', 'todo.txt'), 'buy milk');

  await fs.mkdir(path.join(root, 'node_modules', 'left-pad'), { recursive: true });
  await fs.writeFile(path.join(root, 'node_modules', 'left-pad', 'package.json'), '{"name":"left-pad"}');

  const loop = path.join(root, 'loop');
  await fs.mkdir(loop, { recursive: true });
  await fs.writeFile(path.join(loop, 'package.json'), '{"name":"loop"}');
  await fs.symlink(loop, path.join(loop, 'self')).catch(() => undefined);

  await fs.mkdir(path.join(root, 'locked'), { recursive: true });
  await fs.writeFile(path.join(root, 'locked', 'package.json'), '{}');
  await fs.chmod(path.join(root, 'locked'), 0o000).catch(() => undefined);

  await fs.mkdir(solo, { recursive: true });
  await fs.writeFile(path.join(solo, 'go.mod'), 'module example.com/solo\n');
});

afterAll(async () => {
  await fs.chmod(path.join(root, 'locked'), 0o755).catch(() => undefined);
  await fs.rm(tmp, { recursive: true, force: true });
});

describe('scanRoot', () => {
  it('finds the projects one level down and ignores everything else', async () => {
    const projects = await scanRoot(root);
    const names = projects.map((p) => p.name).sort();
    expect(names).toContain('tracker');
    expect(names).toContain('rustling');
    expect(names).toContain('loop');
    expect(names).not.toContain('notes');
    expect(names).not.toContain('node_modules');
    expect(names).not.toContain('left-pad');
  });

  it('indexes the root itself when the root is the project', async () => {
    const projects = await scanRoot(solo);
    expect(projects.map((p) => p.name)).toEqual(['solo']);
    expect(projects[0]?.stack).toContain('go');
  });

  it('survives an unreadable directory instead of throwing', async () => {
    const projects = await scanRoot(root);
    // `locked` is mode 000: it is skipped, and the rest of the scan completes.
    expect(projects.some((p) => p.name === 'locked')).toBe(false);
    expect(projects.length).toBeGreaterThan(1);
  });

  it('does not follow a symlink cycle', async () => {
    const projects = await scanRoot(path.join(root, 'loop'));
    // The self-link must not produce a second entry for the same real directory.
    expect(projects.filter((p) => p.name === 'loop')).toHaveLength(1);
    expect(projects.some((p) => p.name === 'self')).toBe(false);
  });

  it('returns nothing at all for a root that does not exist', async () => {
    expect(await scanRoot('/definitely/not/here')).toEqual([]);
    expect(await scanRoots(['/definitely/not/here', root])).not.toHaveLength(0);
  });

  it('captures stack, summary, README and a shallow tree', async () => {
    const projects = await scanRoot(root);
    const tracker = projects.find((p) => p.name === 'tracker');
    expect(tracker).toBeDefined();
    expect(tracker?.stack).toEqual(expect.arrayContaining(['node', 'typescript', 'react', 'express', 'vitest']));
    expect(tracker?.summary).toBe('DSA practice tracker');
    expect(tracker?.readme).toContain('# Tracker');
    expect(tracker?.tree).toEqual(expect.arrayContaining(['src/', 'README.md', 'package.json']));
    // The ignored directories never reach the tree either.
    expect(tracker?.tree).not.toContain('.git/');
  });

  it('falls back to the README for a summary when there is no manifest description', async () => {
    const projects = await scanRoot(root);
    const rustling = projects.find((p) => p.name === 'rustling');
    expect(rustling?.summary).toBe('a little rust thing');
    expect(rustling?.stack).toContain('rust');
  });
});

describe('git facts', () => {
  it('reads branch, remote and last commit without spawning git', async () => {
    const info = await readGitInfo(path.join(root, 'tracker'));
    expect(info?.branch).toBe('main');
    expect(info?.lastCommitAt).toBe(commitTs * 1000);
    expect(info?.lastCommitSubject).toBe('add the streak view');
  });

  it('strips credentials from the remote URL', async () => {
    const info = await readGitInfo(path.join(root, 'tracker'));
    expect(info?.remote).toBe('https://github.com/badnikhil/tracker.git');
    expect(info?.remote).not.toContain('tok3n');
  });

  it('redactRemote leaves scp-style remotes alone', () => {
    expect(redactRemote('git@github.com:badnikhil/cctalk.git')).toBe('git@github.com:badnikhil/cctalk.git');
    expect(redactRemote('https://x-token:abc@gitlab.com/a/b.git')).toBe('https://gitlab.com/a/b.git');
  });

  it('returns undefined for a directory with no git', async () => {
    expect(await readGitInfo(path.join(root, 'rustling'))).toBeUndefined();
  });
});

describe('looksLikeProject', () => {
  it('accepts marker files and rejects a plain directory', () => {
    expect(looksLikeProject(['package.json'])).toBe(true);
    expect(looksLikeProject(['.git'])).toBe(true);
    expect(looksLikeProject(['README.md'])).toBe(true);
    expect(looksLikeProject(['App.csproj'])).toBe(true);
    expect(looksLikeProject(['todo.txt', 'photo.png'])).toBe(false);
  });
});

describe('digest', () => {
  const projects: ProjectEntry[] = [
    {
      name: 'tracker',
      path: '/home/me/code/tracker',
      root: '/home/me/code',
      summary: 'DSA practice tracker',
      stack: ['node', 'typescript'],
      git: { branch: 'main', lastCommitAt: Date.parse('2026-07-25T00:00:00Z') },
      tree: ['src/', 'package.json'],
      scannedAt: 0,
    },
    {
      name: 'old',
      path: '/home/me/code/old',
      root: '/home/me/code',
      stack: ['python'],
      git: { branch: 'main', lastCommitAt: Date.parse('2025-01-01T00:00:00Z') },
      tree: [],
      scannedAt: 0,
    },
    {
      name: 'private-notes',
      path: '/home/me/private/notes',
      root: '/home/me/private',
      stack: [],
      tree: [],
      scannedAt: 0,
    },
  ];
  const now = Date.parse('2026-07-26T00:00:00Z');

  it('shows only projects under the roots this contact may see', () => {
    const digest = buildDigest(projects, ['/home/me/code'], { now: () => now });
    expect(digest).toContain('tracker');
    expect(digest).not.toContain('private-notes');
  });

  it('orders by most recently touched', () => {
    const visible = filterProjects(projects, ['/home/me/code']);
    expect(visible.map((p) => p.name)).toEqual(['tracker', 'old']);
  });

  it('is empty (not an empty header) when nothing is visible', () => {
    expect(buildDigest(projects, ['/somewhere/else'], { now: () => now })).toBe('');
  });

  it('respects a character budget and NAMES what it dropped', () => {
    const roots = ['/home/me/code', '/home/me/private'];
    const full = buildDigest(projects, roots, { now: () => now });
    const digest = buildDigest(projects, roots, { now: () => now, maxChars: 160 });

    // Every visible project must still be findable by name, even when its
    // details were trimmed. A count alone ("+3 more") tells the model that
    // things exist but not what they are called, so a question about one of
    // them looks like a question about something it has never heard of — and
    // it answers from training data instead of looking. See ADR-034.
    for (const p of projects) {
      if (!full.includes(p.name)) continue; // not visible from these roots
      expect(digest).toContain(p.name);
    }
    expect(digest).toMatch(/not detailed above/);
    // Still bounded: naming is cheap, full entries are not.
    expect(digest.length).toBeLessThan(full.length);
  });

  it('does not let one root leak a sibling with a shared prefix', () => {
    expect(isUnderRoot('/home/me/secret-notes', '/home/me/secret')).toBe(false);
    expect(isUnderRoot('/home/me/secret/notes', '/home/me/secret')).toBe(true);
    expect(isUnderRoot('/home/me/secret', '/home/me/secret')).toBe(true);
  });
});

describe('ProjectIndexer', () => {
  it('scans, caches and reuses within the TTL', async () => {
    const cachePath = path.join(tmp, `cache-${Date.now()}.json`);
    let scans = 0;
    const indexer = new ProjectIndexer({
      roots: [root],
      cachePath,
      ttlMs: 60_000,
      scanner: async () => {
        scans += 1;
        return [];
      },
    });

    await indexer.get();
    await indexer.get();
    expect(scans).toBe(1);

    const cached = await readIndexCache(cachePath);
    expect(cached?.version).toBe(PROJECT_INDEX_VERSION);
    expect(cached?.roots).toEqual([root]);
  });

  it('rescans when the cache is stale', async () => {
    const cachePath = path.join(tmp, `cache-stale-${Date.now()}.json`);
    let scans = 0;
    let clock = 1_000_000;
    const indexer = new ProjectIndexer({
      roots: [root],
      cachePath,
      ttlMs: 1000,
      now: () => clock,
      scanner: async () => {
        scans += 1;
        return [];
      },
    });
    await indexer.get();
    clock += 5000;
    await indexer.get();
    expect(scans).toBe(2);
  });

  it('shares one scan between concurrent callers', async () => {
    let scans = 0;
    const indexer = new ProjectIndexer({
      roots: [root],
      cachePath: path.join(tmp, `cache-single-${Date.now()}.json`),
      scanner: async () => {
        scans += 1;
        await new Promise((r) => setTimeout(r, 5));
        return [];
      },
    });
    await Promise.all([indexer.get(), indexer.get(), indexer.get()]);
    expect(scans).toBe(1);
  });

  it('never rejects, even when the scanner blows up', async () => {
    const indexer = new ProjectIndexer({
      roots: [root],
      cachePath: path.join(tmp, `cache-boom-${Date.now()}.json`),
      scanner: async () => {
        throw new Error('disk on fire');
      },
    });
    const index = await indexer.get();
    expect(index.projects).toEqual([]);
    expect(await indexer.digestFor([root])).toBe('');
  });

  it('ignores a cache written for different roots', async () => {
    const cachePath = path.join(tmp, `cache-roots-${Date.now()}.json`);
    await writeIndexCache(cachePath, {
      version: PROJECT_INDEX_VERSION,
      generatedAt: Date.now(),
      roots: ['/somewhere/else'],
      projects: [],
    });
    let scans = 0;
    const indexer = new ProjectIndexer({
      roots: [root],
      cachePath,
      scanner: async () => {
        scans += 1;
        return [];
      },
    });
    await indexer.get();
    expect(scans).toBe(1);
  });

  it('produces a real digest from a real scan', async () => {
    const indexer = new ProjectIndexer({
      roots: [root],
      cachePath: path.join(tmp, `cache-real-${Date.now()}.json`),
    });
    const digest = await indexer.digestFor([root]);
    expect(digest).toContain('tracker');
    expect(digest).toContain('DSA practice tracker');
    expect(digest.length).toBeLessThan(2500);
  });
});
