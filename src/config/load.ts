import fs from 'node:fs/promises';
import path from 'node:path';
import * as z from 'zod';

import { cctalkHome, resolvePath } from '../util/paths.js';
import { ConfigSchema, type Config } from './schema.js';

/**
 * Config loading: find the file, strip JSONC, parse, validate, cross-check
 * against the registries — and on any failure throw one `ConfigError` whose
 * message a human can act on without opening the source.
 */

export class ConfigError extends Error {
  readonly details: string[];
  readonly sourcePath: string | undefined;

  constructor(summary: string, details: string[] = [], sourcePath?: string) {
    const where = sourcePath ? `\n  file: ${sourcePath}` : '';
    const body = details.length > 0 ? `\n${details.map((d) => `  - ${d}`).join('\n')}` : '';
    super(`${summary}${where}${body}`);
    this.name = 'ConfigError';
    this.details = details;
    this.sourcePath = sourcePath;
  }
}

export const CONFIG_FILENAME = 'cctalk.config.jsonc';

/** Where `loadConfig` looks, in order, when no explicit path is given. */
export function configSearchPaths(cwd: string = process.cwd()): string[] {
  const fromEnv = process.env['CCTALK_CONFIG'];
  const candidates: string[] = [];
  if (fromEnv && fromEnv.trim() !== '') candidates.push(resolvePath(fromEnv, cwd));
  candidates.push(path.join(cwd, 'config', CONFIG_FILENAME));
  candidates.push(path.join(cwd, CONFIG_FILENAME));
  candidates.push(path.join(cctalkHome(), CONFIG_FILENAME));
  return candidates;
}

/**
 * Remove `//` and block comments plus trailing commas from JSONC.
 *
 * Removed characters are replaced by spaces (newlines preserved) rather than
 * deleted, so byte offsets in a later `JSON.parse` error still point at the
 * right line and column of the original file.
 */
export function stripJsonc(input: string): string {
  const out = input.split('');
  let i = 0;
  const n = input.length;

  const blank = (from: number, to: number): void => {
    for (let k = from; k < to; k += 1) {
      if (out[k] !== '\n' && out[k] !== '\r') out[k] = ' ';
    }
  };

  while (i < n) {
    const ch = input[i];

    if (ch === '"') {
      i += 1;
      while (i < n) {
        if (input[i] === '\\') {
          i += 2;
          continue;
        }
        if (input[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (ch === '/' && input[i + 1] === '/') {
      const start = i;
      while (i < n && input[i] !== '\n') i += 1;
      blank(start, i);
      continue;
    }

    if (ch === '/' && input[i + 1] === '*') {
      const start = i;
      i += 2;
      while (i < n && !(input[i] === '*' && input[i + 1] === '/')) i += 1;
      i = Math.min(i + 2, n);
      blank(start, i);
      continue;
    }

    i += 1;
  }

  // Trailing commas: `, }` / `, ]` -> `  }` / `  ]`. Safe now that comments and
  // string contents can no longer contain a stray comma-before-brace.
  const stage1 = out.join('');
  const stripped = stage1.split('');
  let j = 0;
  while (j < stripped.length) {
    if (stripped[j] === '"') {
      j += 1;
      while (j < stripped.length) {
        if (stripped[j] === '\\') {
          j += 2;
          continue;
        }
        if (stripped[j] === '"') {
          j += 1;
          break;
        }
        j += 1;
      }
      continue;
    }
    if (stripped[j] === ',') {
      let k = j + 1;
      while (k < stripped.length && /\s/.test(stripped[k] as string)) k += 1;
      if (stripped[k] === '}' || stripped[k] === ']') stripped[j] = ' ';
    }
    j += 1;
  }

  return stripped.join('');
}

function lineColOf(text: string, offset: number): { line: number; column: number; snippet: string } {
  const before = text.slice(0, Math.max(0, offset));
  const line = before.split('\n').length;
  const column = offset - before.lastIndexOf('\n');
  const snippet = text.split('\n')[line - 1] ?? '';
  return { line, column, snippet: snippet.trim() };
}

function formatIssuePath(issuePath: ReadonlyArray<PropertyKey>): string {
  if (issuePath.length === 0) return '(root)';
  return issuePath
    .map((segment, index) =>
      typeof segment === 'number' ? `[${segment}]` : index === 0 ? String(segment) : `.${String(segment)}`,
    )
    .join('');
}

/** Turn a ZodError into one human-readable bullet per problem. */
export function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => `${formatIssuePath(issue.path)}: ${issue.message}`);
}

export interface LoadConfigOptions {
  /** Explicit config file path. Skips the search order. */
  path?: string;
  /** Base directory for relative search paths. Defaults to `process.cwd()`. */
  cwd?: string;
  /**
   * Channel names the process actually has registered. When provided, a config
   * block for an unknown channel is a startup error instead of a silent no-op.
   */
  knownChannels?: Iterable<string>;
  /** Runner names the process has registered. Validates `agent.runner`. */
  knownRunners?: Iterable<string>;
}

export interface LoadedConfig {
  config: Config;
  /** Absolute path the config was read from. */
  sourcePath: string;
}

/** Validate an already-parsed object. Exported for tests and for `--check` tooling. */
export function parseConfig(data: unknown, sourcePath?: string): Config {
  const result = ConfigSchema.safeParse(data);
  if (!result.success) {
    throw new ConfigError(
      `cctalk config is invalid (${result.error.issues.length} problem(s))`,
      formatZodIssues(result.error),
      sourcePath,
    );
  }
  return result.data;
}

/** Cross-check names that only the running process knows about. */
export function checkAgainstRegistries(
  config: Config,
  opts: Pick<LoadConfigOptions, 'knownChannels' | 'knownRunners'>,
  sourcePath?: string,
): void {
  const details: string[] = [];

  if (opts.knownChannels) {
    const known = new Set(opts.knownChannels);
    for (const name of Object.keys(config.channels)) {
      if (!known.has(name)) {
        details.push(
          `channels.${name}: no channel named "${name}" is registered. ` +
            `Registered: ${known.size > 0 ? [...known].join(', ') : '(none)'}.`,
        );
      }
    }
  }

  if (opts.knownRunners) {
    const known = new Set(opts.knownRunners);
    if (!known.has(config.agent.runner)) {
      details.push(
        `agent.runner: no runner named "${config.agent.runner}" is registered. ` +
          `Registered: ${known.size > 0 ? [...known].join(', ') : '(none)'}.`,
      );
    }
  }

  if (details.length > 0) {
    throw new ConfigError('cctalk config references things that do not exist', details, sourcePath);
  }
}

export async function loadConfig(opts: LoadConfigOptions = {}): Promise<LoadedConfig> {
  const cwd = opts.cwd ?? process.cwd();
  const candidates = opts.path ? [resolvePath(opts.path, cwd)] : configSearchPaths(cwd);

  let sourcePath: string | undefined;
  let text: string | undefined;
  for (const candidate of candidates) {
    try {
      text = await fs.readFile(candidate, 'utf8');
      sourcePath = candidate;
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'EISDIR') continue;
      throw new ConfigError(`could not read cctalk config: ${String(err)}`, [], candidate);
    }
  }

  if (text === undefined || sourcePath === undefined) {
    throw new ConfigError(
      'no cctalk config file found',
      [
        ...candidates.map((c) => `looked at: ${c}`),
        'copy config/cctalk.config.example.jsonc to config/cctalk.config.jsonc and edit it',
      ],
    );
  }

  let data: unknown;
  try {
    data = JSON.parse(stripJsonc(text));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const match = /position\s+(\d+)/.exec(message);
    const details = [message];
    if (match?.[1]) {
      const { line, column, snippet } = lineColOf(text, Number(match[1]));
      details.push(`at line ${line}, column ${column}: ${snippet}`);
    }
    throw new ConfigError('cctalk config is not valid JSONC', details, sourcePath);
  }

  const config = parseConfig(data, sourcePath);
  checkAgainstRegistries(config, opts, sourcePath);

  return { config, sourcePath };
}
