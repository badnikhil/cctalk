import fs from 'node:fs/promises';
import { constants as FS } from 'node:fs';
import path from 'node:path';

import { getPolicy, PolicyError } from '../agent/policy.js';
import { configuredPolicyNames, enabledChannels, globalSessionCwd } from '../config/resolve.js';
import type { Config } from '../config/schema.js';
import type { Logger } from '../util/logger.js';

/**
 * Startup preflight.
 *
 * The predecessor tool accepted a bad configuration and only exploded on the
 * user's first real message — from a phone, away from the laptop, with no way to
 * see the error. Everything checkable is therefore checked here, before a single
 * channel connects, and a failure prints every problem at once instead of one
 * per restart.
 *
 * The rule: if it can be verified without talking to a chat platform, verify it
 * now. Config *shape* is already validated by `loadConfig` (ADR-008); this is
 * about the world the config points at — does that binary exist, is that
 * directory really there.
 */

export class PreflightError extends Error {
  readonly details: string[];

  constructor(details: string[]) {
    super(`cctalk cannot start (${details.length} problem(s)):\n${details.map((d) => `  - ${d}`).join('\n')}`);
    this.name = 'PreflightError';
    this.details = details;
  }
}

export interface PreflightOptions {
  /** Skip the `agent.binary` check (tests with a fake runner). */
  skipBinaryCheck?: boolean;
  /** Override `$PATH` lookup, for tests. */
  env?: NodeJS.ProcessEnv;
  /**
   * Channels exempt from the "enabled but no contact uses this prefix" warning.
   * The console harness speaks *as* another channel's contact on purpose, so
   * the warning would be wrong there and nowhere else.
   */
  quietChannels?: string[];
}

export interface PreflightReport {
  problems: string[];
  warnings: string[];
  /** Absolute path of the resolved agent binary, when it was found. */
  binaryPath?: string;
}

async function isExecutableFile(file: string): Promise<boolean> {
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile()) return false;
    await fs.access(file, FS.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve a bare command name through `$PATH`, or check an explicit path. */
export async function findExecutable(
  binary: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  if (binary.includes(path.sep) || path.isAbsolute(binary)) {
    return (await isExecutableFile(binary)) ? binary : undefined;
  }
  const pathVar = env['PATH'] ?? '';
  for (const dir of pathVar.split(path.delimiter)) {
    if (dir.trim() === '') continue;
    const candidate = path.join(dir, binary);
    if (await isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

export async function preflight(config: Config, opts: PreflightOptions = {}): Promise<PreflightReport> {
  const problems: string[] = [];
  const warnings: string[] = [];
  const report: PreflightReport = { problems, warnings };

  // 1. The agent binary must exist and be executable.
  if (!opts.skipBinaryCheck) {
    const resolved = await findExecutable(config.agent.binary, opts.env);
    if (resolved) {
      report.binaryPath = resolved;
    } else {
      problems.push(
        `agent.binary: "${config.agent.binary}" is not an executable file` +
          (config.agent.binary.includes(path.sep)
            ? '. Check the path (`which claude` prints the right one).'
            : ' on $PATH. Set agent.binary to the absolute path (`which claude`).'),
      );
    }
  }

  // 2. Every root a contact may read must exist. A typo'd root means the agent
  //    starts in a directory that is not there and every answer is "I can't see
  //    anything" — a failure that is very hard to diagnose from a phone.
  const checked = new Map<string, string | undefined>();
  for (const contact of config.contacts) {
    if (!contact.enabled) continue;
    for (const root of contact.roots) {
      if (!checked.has(root)) {
        checked.set(root, await describeRootProblem(root));
      }
      const problem = checked.get(root);
      if (problem) problems.push(`contacts[${contact.id}].roots: ${problem}`);
    }
  }

  // 3. The global session's working directory, when it is not simply one of
  //    the contact roots already checked above.
  if (config.session.scope === 'global') {
    const cwd = globalSessionCwd(config);
    if (cwd !== undefined && !checked.has(cwd)) {
      const problem = await describeRootProblem(cwd);
      if (problem) problems.push(`session.cwd: ${problem}`);
    }
  }

  // 4. Every policy name the config can produce must be a registered preset.
  //    `getPolicy()` throws on an unknown name rather than defaulting (which is
  //    right — guessing is how a read-write run happens by accident), but it
  //    throws in the runner, mid-question, from a phone. Checking here turns a
  //    typo in `policyByRole` into a boot error with the list of valid names.
  for (const name of configuredPolicyNames(config)) {
    try {
      getPolicy(name);
    } catch (err) {
      problems.push(
        err instanceof PolicyError
          ? `permission policy: ${err.message}`
          : `permission policy "${name}" could not be resolved: ${String(err)}`,
      );
    }
  }

  // 5. Something has to be listening.
  const enabled = enabledChannels(config);
  if (enabled.length === 0) {
    problems.push(
      'channels: no channel is enabled. Set `"enabled": true` on at least one block under "channels".',
    );
  }

  // 6. Warnings — wrong, but not worth refusing to start over.
  if (config.contacts.length === 0) {
    warnings.push('contacts is empty: the bot will silently ignore every message (default deny).');
  }
  if (config.contacts.every((c) => !c.enabled) && config.contacts.length > 0) {
    warnings.push('every contact is disabled: the bot will ignore every message.');
  }
  const quiet = new Set(opts.quietChannels ?? []);
  for (const name of enabled) {
    if (quiet.has(name)) continue;
    if (!config.contacts.some((c) => c.id.startsWith(`${name}:`) && c.enabled)) {
      warnings.push(`channel "${name}" is enabled but no enabled contact uses a "${name}:" id.`);
    }
  }

  return report;
}

async function describeRootProblem(root: string): Promise<string | undefined> {
  try {
    const stat = await fs.stat(root);
    if (!stat.isDirectory()) return `"${root}" is not a directory`;
    await fs.access(root, FS.R_OK | FS.X_OK);
    return undefined;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return `"${root}" does not exist`;
    if (code === 'EACCES') return `"${root}" is not readable by this user`;
    return `"${root}" is unusable (${String(code ?? err)})`;
  }
}

/** Run preflight and throw `PreflightError` if anything is wrong. Logs warnings. */
export async function assertPreflight(
  config: Config,
  logger: Logger,
  opts: PreflightOptions = {},
): Promise<PreflightReport> {
  const report = await preflight(config, opts);
  for (const warning of report.warnings) logger.warn(warning);
  if (report.problems.length > 0) throw new PreflightError(report.problems);
  return report;
}
