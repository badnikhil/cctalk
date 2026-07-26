import fs from 'node:fs/promises';
import path from 'node:path';

import type { GitInfo } from './types.js';

/**
 * Git facts, read straight out of `.git/` — no subprocess.
 *
 * Spawning `git` per project would mean N process spawns per scan, a hard
 * dependency on git being installed, and an unbounded stall when a repo lives on
 * a dead network mount. Everything we need (branch, origin URL, last commit
 * time and subject) is plain text in three small files.
 *
 * Credentials are stripped from the remote URL: an embedded
 * `https://user:token@github.com/...` would otherwise be copied into a system
 * prompt on every single request.
 */

const MAX_FILE_BYTES = 512 * 1024;

async function readCapped(file: string): Promise<string | undefined> {
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return undefined;
    return await fs.readFile(file, 'utf8');
  } catch {
    return undefined;
  }
}

/** Remove `user:password@` (and a bare `user@` for http(s)) from a remote URL. */
export function redactRemote(url: string): string {
  const trimmed = url.trim();
  const match = /^([a-z][a-z0-9+.-]*:\/\/)([^/@]*@)?(.*)$/i.exec(trimmed);
  if (match) {
    const scheme = match[1] ?? '';
    const rest = match[3] ?? '';
    return `${scheme}${rest}`;
  }
  // scp-style `git@github.com:user/repo.git` carries no secret; leave it alone.
  return trimmed;
}

/** Resolve the real git directory for `dir`, honouring `.git` files (worktrees). */
export async function resolveGitDir(dir: string): Promise<string | undefined> {
  const dotGit = path.join(dir, '.git');
  try {
    const stat = await fs.stat(dotGit);
    if (stat.isDirectory()) return dotGit;
    if (stat.isFile()) {
      const text = await readCapped(dotGit);
      const match = text ? /^gitdir:\s*(.+)$/m.exec(text) : null;
      if (!match?.[1]) return undefined;
      const target = match[1].trim();
      return path.isAbsolute(target) ? target : path.resolve(dir, target);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function parseOriginUrl(configText: string): string | undefined {
  // Minimal INI walk: find [remote "origin"], else the first [remote "..."].
  const lines = configText.split('\n');
  let section = '';
  let firstRemote: string | undefined;
  let originUrl: string | undefined;
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith('[')) {
      section = line;
      continue;
    }
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (key !== 'url' || !section.startsWith('[remote')) continue;
    if (/^\[remote\s+"origin"\]$/.test(section)) originUrl ??= value;
    firstRemote ??= value;
  }
  const chosen = originUrl ?? firstRemote;
  return chosen ? redactRemote(chosen) : undefined;
}

/** Last reflog line: `<old> <new> <name> <email> <ts> <tz>\t<action>: <subject>`. */
function parseReflogTail(text: string): { at?: number; subject?: string } {
  const lines = text.split('\n').filter((l) => l.trim() !== '');
  const last = lines[lines.length - 1];
  if (!last) return {};
  const tab = last.indexOf('\t');
  const head = tab === -1 ? last : last.slice(0, tab);
  const message = tab === -1 ? '' : last.slice(tab + 1);
  const stamp = /\s(\d{9,})\s([+-]\d{4})\s*$/.exec(head);
  const at = stamp?.[1] ? Number(stamp[1]) * 1000 : undefined;
  const colon = message.indexOf(': ');
  const subject = colon === -1 ? message.trim() : message.slice(colon + 2).trim();
  return {
    ...(at !== undefined && Number.isFinite(at) ? { at } : {}),
    ...(subject ? { subject: subject.slice(0, 120) } : {}),
  };
}

/**
 * Read git facts for a project directory. Returns `undefined` when the
 * directory is not a git repo. Never throws.
 */
export async function readGitInfo(dir: string): Promise<GitInfo | undefined> {
  const gitDir = await resolveGitDir(dir);
  if (!gitDir) return undefined;

  const info: GitInfo = {};

  const head = await readCapped(path.join(gitDir, 'HEAD'));
  if (head) {
    const ref = /^ref:\s*refs\/heads\/(.+)$/m.exec(head.trim());
    if (ref?.[1]) info.branch = ref[1].trim();
    else if (/^[0-9a-f]{7,40}$/i.test(head.trim())) info.branch = `detached@${head.trim().slice(0, 7)}`;
  }

  const configText = await readCapped(path.join(gitDir, 'config'));
  if (configText) {
    const remote = parseOriginUrl(configText);
    if (remote) info.remote = remote;
  }

  const reflog = await readCapped(path.join(gitDir, 'logs', 'HEAD'));
  if (reflog) {
    const { at, subject } = parseReflogTail(reflog);
    if (at !== undefined) info.lastCommitAt = at;
    if (subject !== undefined) info.lastCommitSubject = subject;
  }

  if (info.lastCommitAt === undefined && info.branch) {
    // No reflog (fresh clone with --no-log, or a bare-ish layout): the ref file's
    // mtime is a good enough "when did this last move".
    try {
      const refPath = path.join(gitDir, 'refs', 'heads', info.branch);
      const stat = await fs.stat(refPath);
      info.lastCommitAt = stat.mtimeMs;
    } catch {
      // no branch ref on disk (packed-refs only) — leave it unknown
    }
  }

  return Object.keys(info).length > 0 ? info : {};
}
