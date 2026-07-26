import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { GUARD_ENV, policyEnv, policyFlags, type PolicyPreset } from '../policy.js';

/**
 * Building the `claude` command line, its environment, and the inline settings
 * that install the guard hook. Shared by both runners so there is exactly one
 * place where "how do we invoke the CLI safely" is decided.
 *
 * ## Two argv rules that are easy to get wrong
 *
 * 1. **The prompt goes on stdin, never as a positional argument.** `--tools`,
 *    `--allowedTools`, `--disallowedTools` and `--add-dir` are *variadic* in the
 *    CLI's parser, so a trailing positional gets swallowed as another tool name.
 *    Feeding the prompt on stdin removes the failure mode entirely — and keeps
 *    a contact's question out of `ps` output, which is a small privacy win.
 *
 * 2. **Never `--bare`.** It is the documented recommendation for scripted calls
 *    and it *skips hooks*. Hooks are the enforcement layer. See ADR-014.
 */

// ---------------------------------------------------------------------------
// locating the guard
// ---------------------------------------------------------------------------

const HERE = path.dirname(fileURLToPath(import.meta.url));

export class GuardNotFoundError extends Error {
  constructor(searched: string[]) {
    super(
      'cctalk cannot find hooks/guard.mjs, which is the permission guard. Refusing to run ' +
        'the agent without it. Looked in:\n' +
        searched.map((p) => `  - ${p}`).join('\n') +
        `\nSet ${GUARD_ENV_OVERRIDE} to an explicit path if the layout is unusual.`,
    );
    this.name = 'GuardNotFoundError';
  }
}

const GUARD_ENV_OVERRIDE = 'CCTALK_GUARD_PATH';

/**
 * Absolute path to `hooks/guard.mjs`.
 *
 * `hooks/` sits at the repo root, and this file lands at `src/agent/claude-cli/`
 * under tsx and `dist/agent/claude-cli/` after a build — three levels up in both
 * cases, so one relative path covers dev and prod.
 *
 * Throws when it cannot be found. That is the point: a missing guard must stop
 * the runner from being constructed, not silently produce unguarded runs.
 */
export function resolveGuardPath(
  env: NodeJS.ProcessEnv = process.env,
  /** Search roots. Injectable so a test can exercise the not-found path. */
  where: { here?: string; cwd?: string } = {},
): string {
  const here = where.here ?? HERE;
  const cwd = where.cwd ?? process.cwd();
  const override = env[GUARD_ENV_OVERRIDE];
  const candidates = [
    ...(override && override.trim() !== '' ? [path.resolve(override.trim())] : []),
    path.resolve(here, '../../../hooks/guard.mjs'),
    path.resolve(here, '../../../../hooks/guard.mjs'),
    path.resolve(cwd, 'hooks/guard.mjs'),
  ];

  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Next candidate.
    }
  }
  throw new GuardNotFoundError(candidates);
}

/**
 * The inline `--settings` JSON that installs the guard as a `PreToolUse` hook.
 *
 * `matcher: '*'` means every tool, including ones we do not know about yet —
 * which is the whole point, since the guard's allowlist is what decides.
 */
export function guardSettingsJson(guardPath: string, nodeBinary = process.execPath): string {
  return JSON.stringify({
    hooks: {
      PreToolUse: [
        {
          matcher: '*',
          hooks: [
            {
              type: 'command',
              // Quoted because either path may contain spaces.
              command: `"${nodeBinary}" "${guardPath}"`,
              timeout: 15,
            },
          ],
        },
      ],
    },
  });
}

// ---------------------------------------------------------------------------
// argv
// ---------------------------------------------------------------------------

export interface CliInvocation {
  binary: string;
  model: string;
  policy: PolicyPreset;
  /** Working directory: the contact's first root. */
  cwd: string;
  /** Every directory the run may read. */
  roots: readonly string[];
  denyGlobs?: readonly string[];
  /** Resume this bridge-owned session. */
  resumeSessionId?: string;
  /** Create a session with this id. Ignored when `resumeSessionId` is set. */
  newSessionId?: string;
  systemPromptAppend?: string;
  maxTurns?: number;
  maxBudgetUsd?: number;
  /** true for the persistent runner (one process, many turns on stdin). */
  streamInput?: boolean;
  guardPath: string;
  runId: string;
  guardLogFile?: string;
  guardVerbose?: boolean;
}

/**
 * Build argv.
 *
 * Ordering matters only in one respect: the variadic tool flags produced by
 * `policyFlags()` are followed immediately by non-variadic flags, and the list
 * never ends with a bare value. See the argv rules at the top of this file.
 */
export function buildArgs(inv: CliInvocation): string[] {
  const args: string[] = [
    '--print',
    '--output-format',
    'stream-json',
    // stream-json output requires --verbose; without it the CLI refuses.
    '--verbose',
    '--model',
    inv.model,
  ];

  // --permission-mode, --tools, --allowedTools, --disallowedTools.
  args.push(...policyFlags(inv.policy));

  // Hardening, all verified live against 2.1.220:
  //   --strict-mcp-config      with no --mcp-config, loads zero MCP servers.
  //                            Without it the user's own servers (github, ...)
  //                            are attached to a run driven by a chat message,
  //                            which would hand a remote contact write access
  //                            to repositories. This is not optional.
  //   --disable-slash-commands drops skills/commands from the session.
  //   --setting-sources ""     ignores user/project/local settings.json, so a
  //                            stray `permissions.allow` cannot widen a run.
  //                            The inline --settings below still applies.
  args.push('--strict-mcp-config', '--disable-slash-commands');
  args.push('--setting-sources', settingSources());

  // Extra readable roots beyond cwd. The guard is the real boundary; this stops
  // the CLI from refusing legitimate reads in a contact's second project.
  for (const root of inv.roots) {
    if (root !== inv.cwd) args.push('--add-dir', root);
  }

  // Installs the PreToolUse guard. Placed after --add-dir so the variadic
  // --add-dir is terminated by a flag rather than by a value.
  args.push('--settings', guardSettingsJson(inv.guardPath));

  if (inv.systemPromptAppend !== undefined && inv.systemPromptAppend.trim() !== '') {
    args.push('--append-system-prompt', inv.systemPromptAppend);
  }
  if (inv.maxTurns !== undefined) args.push('--max-turns', String(inv.maxTurns));
  if (inv.maxBudgetUsd !== undefined) args.push('--max-budget-usd', String(inv.maxBudgetUsd));

  // Session handling. `--session-id` CREATES; reusing one fails with
  // "Session ID <uuid> is already in use". Continuation is always `--resume`,
  // which returns the SAME id every turn (`--fork-session` would mint a new
  // one, which we never want). `-c/--continue` is directory-scoped and unused.
  if (inv.resumeSessionId !== undefined) {
    args.push('--resume', inv.resumeSessionId);
  } else if (inv.newSessionId !== undefined) {
    args.push('--session-id', inv.newSessionId);
  }

  if (inv.streamInput === true) args.push('--input-format', 'stream-json');

  return args;
}

/**
 * `--setting-sources` value. Empty (ignore all settings files) unless the host
 * explicitly opts back in — an escape hatch for a machine whose auth lives in
 * `~/.claude/settings.json`.
 */
function settingSources(env: NodeJS.ProcessEnv = process.env): string {
  const override = env['CCTALK_SETTING_SOURCES'];
  return override === undefined ? '' : override;
}

// ---------------------------------------------------------------------------
// environment
// ---------------------------------------------------------------------------

/**
 * The child's environment: the parent's, plus everything `hooks/guard.mjs`
 * needs. The guard denies on missing env, so this function is load-bearing.
 */
export function buildEnv(
  inv: CliInvocation,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return {
    ...base,
    ...policyEnv(
      {
        policy: inv.policy,
        roots: inv.roots,
        ...(inv.denyGlobs === undefined ? {} : { denyGlobs: inv.denyGlobs }),
        runId: inv.runId,
        ...(inv.guardLogFile === undefined ? {} : { logFile: inv.guardLogFile }),
        ...(inv.guardVerbose === undefined ? {} : { verbose: inv.guardVerbose }),
      },
      path.delimiter,
    ),
  };
}

/** One NDJSON turn for `--input-format stream-json`. Includes the newline. */
export function streamInputLine(prompt: string): string {
  return `${JSON.stringify({ type: 'user', message: { role: 'user', content: prompt } })}\n`;
}

export { GUARD_ENV };
