import path from 'node:path';

import type { ProjectEntry } from './types.js';

/**
 * The digest — the part that actually reaches Claude.
 *
 * It is prepended to the system prompt of **every** request, so it is budgeted
 * like something that costs money on every message, because it does. One line
 * per project plus at most two continuation lines; hard character ceiling; the
 * least recently touched projects are the ones that get dropped.
 *
 * It is also a **security boundary**: only projects under the roots this contact
 * is allowed to see are ever rendered (ADR-003). Filtering happens here, on a
 * path-boundary comparison, not with a bare `startsWith` (which would let
 * `/home/me/secret-notes` match the root `/home/me/secret`).
 */

export interface DigestOptions {
  /** Hard ceiling on the rendered digest. */
  maxChars?: number;
  /** Max projects listed before collapsing into a "+N more" line. */
  maxProjects?: number;
  now?: () => number;
}

const DEFAULTS = { maxChars: 2200, maxProjects: 25 } as const;

/** Is `candidate` inside `root` (or equal to it)? Path-boundary aware. */
export function isUnderRoot(candidate: string, root: string): boolean {
  const normalizedRoot = path.resolve(root);
  const normalized = path.resolve(candidate);
  if (normalized === normalizedRoot) return true;
  const rel = path.relative(normalizedRoot, normalized);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * How recently a project was touched, for digest ordering.
 *
 * Last commit if there is one, else the directory mtime. Using the commit date
 * alone scores an uncommitted project as 0 and sorts it below everything — so
 * a repo someone created today and is actively building falls off the end of a
 * budgeted digest, which is precisely backwards (ADR-034).
 */
function recencyOf(p: ProjectEntry): number {
  return p.git?.lastCommitAt ?? p.modifiedAt ?? 0;
}

/** Projects visible from `roots`, most recently touched first. */
export function filterProjects(projects: readonly ProjectEntry[], roots: readonly string[]): ProjectEntry[] {
  const visible = projects.filter((p) => roots.some((root) => isUnderRoot(p.path, root)));
  return visible.sort((a, b) => {
    const at = recencyOf(a);
    const bt = recencyOf(b);
    if (at !== bt) return bt - at;
    return a.name.localeCompare(b.name);
  });
}

function humanAge(ms: number): string {
  const days = Math.floor(ms / 86_400_000);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo ago`;
  return `${Math.floor(days / 365)}y ago`;
}

function projectLines(project: ProjectEntry, now: number): string[] {
  const bits: string[] = [];
  if (project.stack.length > 0) bits.push(project.stack.slice(0, 5).join(', '));
  if (project.git?.branch) bits.push(`git:${project.git.branch}`);
  if (project.git?.lastCommitAt) bits.push(`last commit ${humanAge(now - project.git.lastCommitAt)}`);

  const header = `- ${project.name} — ${project.path}${bits.length > 0 ? ` [${bits.join('; ')}]` : ''}`;
  const lines = [header];
  if (project.summary) lines.push(`    ${project.summary}`);
  if (project.tree.length > 0) lines.push(`    top: ${project.tree.join(' ')}`);
  return lines;
}

/**
 * Render the digest for a set of roots. Returns `''` when there is nothing
 * useful to say — an empty digest must never become an empty section header.
 */
export function buildDigest(
  projects: readonly ProjectEntry[],
  roots: readonly string[],
  opts: DigestOptions = {},
): string {
  const maxChars = opts.maxChars ?? DEFAULTS.maxChars;
  const maxProjects = opts.maxProjects ?? DEFAULTS.maxProjects;
  const now = (opts.now ?? Date.now)();

  const visible = filterProjects(projects, roots);
  if (visible.length === 0) return '';

  const head =
    'Projects this person may ask about (read-only; absolute paths, most recently active first):';
  const out: string[] = [head];
  let used = head.length;
  let shown = 0;

  for (const project of visible.slice(0, maxProjects)) {
    const lines = projectLines(project, now);
    const cost = lines.reduce((sum, l) => sum + l.length + 1, 0);
    if (used + cost > maxChars && shown > 0) break;
    out.push(...lines);
    used += cost;
    shown += 1;
  }

  // Name what was trimmed. "(+6 more)" tells the model six things exist but not
  // what they are called, so a question about one of them reads as a question
  // about nothing it knows — and the model answers from training data instead of
  // saying it has not heard of it. That is how "what is cctalk?" came back as a
  // description of the coin-acceptor serial protocol (ADR-034). Names alone are
  // cheap and turn a confident wrong answer into a correct "I know of it, let me
  // look".
  const omittedNames = visible.slice(shown).map((p) => p.name);
  if (omittedNames.length > 0) {
    out.push(
      `- also under these roots, not detailed above (ask and I can look): ${omittedNames.join(', ')}`,
    );
  }

  return out.join('\n');
}
