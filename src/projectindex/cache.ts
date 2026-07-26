import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { cctalkHome } from '../util/paths.js';
import type { Logger } from '../util/logger.js';
import { PROJECT_INDEX_VERSION, type ProjectIndex } from './types.js';

/**
 * Index cache: `~/.cctalk/index.json`.
 *
 * Same durability posture as the store (ADR-009) — atomic temp→rename, 0600 —
 * but a *softer* failure mode: this file is pure cache. A corrupt or missing
 * cache means "rescan", never "fail".
 */

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

export function defaultIndexPath(): string {
  return path.join(cctalkHome(), 'index.json');
}

export async function readIndexCache(file: string, logger?: Logger): Promise<ProjectIndex | undefined> {
  try {
    const text = await fs.readFile(file, 'utf8');
    const parsed = JSON.parse(text) as Partial<ProjectIndex>;
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      parsed.version !== PROJECT_INDEX_VERSION ||
      !Array.isArray(parsed.projects) ||
      !Array.isArray(parsed.roots) ||
      typeof parsed.generatedAt !== 'number'
    ) {
      return undefined;
    }
    return {
      version: PROJECT_INDEX_VERSION,
      generatedAt: parsed.generatedAt,
      roots: parsed.roots,
      projects: parsed.projects,
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') logger?.debug({ err, file }, 'project index cache unreadable; will rescan');
    return undefined;
  }
}

export async function writeIndexCache(file: string, index: ProjectIndex, logger?: Logger): Promise<void> {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await fs.mkdir(dir, { recursive: true, mode: DIR_MODE });
    await fs.writeFile(tmp, JSON.stringify(index), { encoding: 'utf8', mode: FILE_MODE });
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    // A cache we cannot write is a slower bot, not a broken one.
    logger?.warn({ err, file }, 'could not write project index cache');
  }
}
