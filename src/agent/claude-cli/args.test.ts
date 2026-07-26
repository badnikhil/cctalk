import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { GUARD_ENV, getPolicy, toolListArg, READONLY_TOOLS } from '../policy.js';
import {
  GuardNotFoundError,
  buildArgs,
  buildEnv,
  guardSettingsJson,
  resolveGuardPath,
  streamInputLine,
  type CliInvocation,
} from './args.js';

const guardPath = resolveGuardPath();

const invocation: CliInvocation = {
  binary: '/usr/local/bin/claude',
  model: 'sonnet',
  policy: getPolicy('readonly'),
  cwd: '/srv/app',
  roots: ['/srv/app', '/srv/lib'],
  guardPath,
  runId: 'run-1',
  newSessionId: '11111111-1111-4111-8111-111111111111',
};

/** Value that follows `flag`, or undefined. */
function valueOf(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i === -1 ? undefined : args[i + 1];
}

describe('resolveGuardPath', () => {
  it('finds hooks/guard.mjs from the compiled or source layout', () => {
    expect(fs.statSync(guardPath).isFile()).toBe(true);
    expect(guardPath.endsWith(path.join('hooks', 'guard.mjs'))).toBe(true);
  });

  it('honours an explicit override', () => {
    expect(resolveGuardPath({ CCTALK_GUARD_PATH: guardPath })).toBe(guardPath);
  });

  it('throws when the guard cannot be found', () => {
    // Constructing a runner without a guard must fail loudly at startup, never
    // produce an unguarded run at message time.
    const nowhere = path.join(os.tmpdir(), 'cctalk-no-guard-here', 'a', 'b', 'c');
    expect(() =>
      resolveGuardPath({ CCTALK_GUARD_PATH: '/nope/guard.mjs' }, { here: nowhere, cwd: nowhere }),
    ).toThrow(GuardNotFoundError);
    expect(() => resolveGuardPath({}, { here: nowhere, cwd: nowhere })).toThrow(
      /cannot find hooks\/guard\.mjs/,
    );
  });
});

describe('guardSettingsJson', () => {
  it('installs the guard as a PreToolUse hook matching every tool', () => {
    const settings: unknown = JSON.parse(guardSettingsJson(guardPath, '/usr/bin/node'));
    expect(settings).toEqual({
      hooks: {
        PreToolUse: [
          {
            matcher: '*',
            hooks: [
              { type: 'command', command: `"/usr/bin/node" "${guardPath}"`, timeout: 15 },
            ],
          },
        ],
      },
    });
  });

  it('quotes both paths so a space in either cannot split the command', () => {
    const json = guardSettingsJson('/opt/my guard/guard.mjs', '/opt/my node/node');
    expect(json).toContain('\\"/opt/my node/node\\" \\"/opt/my guard/guard.mjs\\"');
  });
});

describe('buildArgs', () => {
  const args = buildArgs(invocation);

  it('never puts the prompt on the command line', () => {
    // The prompt is written to stdin: it keeps a contact's question out of `ps`
    // and, more importantly, avoids being swallowed by a variadic tool flag.
    expect(buildArgs.length).toBe(1);
    expect(args).not.toContain('/srv/app/prompt');
    expect(args.every((a) => !a.includes('?'))).toBe(true);
  });

  it('requests streaming NDJSON output in print mode', () => {
    expect(args).toContain('--print');
    expect(valueOf(args, '--output-format')).toBe('stream-json');
    // stream-json output is rejected without --verbose.
    expect(args).toContain('--verbose');
  });

  it('never passes --bare, which would skip hooks', () => {
    // --bare is the documented recommendation for scripted calls and it skips
    // hooks. Hooks are the enforcement layer. See ADR-014.
    expect(args).not.toContain('--bare');
  });

  it('applies the policy flags', () => {
    expect(valueOf(args, '--permission-mode')).toBe('dontAsk');
    expect(valueOf(args, '--allowedTools')).toBe(toolListArg(READONLY_TOOLS));
    expect(valueOf(args, '--disallowedTools')).toBe('Write Edit NotebookEdit Bash WebFetch');
    expect(valueOf(args, '--tools')).toBe(toolListArg(READONLY_TOOLS));
  });

  it('detaches the run from the user’s MCP servers, skills and settings files', () => {
    // Without --strict-mcp-config the user's own MCP servers (github, ...) get
    // attached to a run driven by a remote chat message.
    expect(args).toContain('--strict-mcp-config');
    expect(args).toContain('--disable-slash-commands');
    expect(valueOf(args, '--setting-sources')).toBe('');
  });

  it('installs the guard hook via inline settings', () => {
    const settings = valueOf(args, '--settings');
    expect(settings).toBeDefined();
    expect(JSON.parse(settings ?? '{}')).toHaveProperty('hooks.PreToolUse');
    expect(settings).toContain(guardPath);
  });

  it('adds every root except the cwd as an extra directory', () => {
    expect(args).toContain('--add-dir');
    expect(valueOf(args, '--add-dir')).toBe('/srv/lib');
    expect(args.filter((a) => a === '--add-dir')).toHaveLength(1);
  });

  it('never ends on a value that a variadic flag could swallow', () => {
    // --tools/--allowedTools/--disallowedTools/--add-dir are variadic; a value
    // in final position would be consumed as one more tool name.
    for (const inv of [
      invocation,
      { ...invocation, streamInput: true },
      { ...invocation, newSessionId: undefined, resumeSessionId: 'sess-9' },
      { ...invocation, roots: ['/srv/app'], systemPromptAppend: 'hi' },
    ]) {
      const built = buildArgs(inv as CliInvocation);
      const variadic = ['--tools', '--allowedTools', '--disallowedTools', '--add-dir'];
      for (const flag of variadic) {
        const i = built.indexOf(flag);
        if (i === -1) continue;
        // The token after the flag's value must itself be a flag.
        expect(built[i + 2]?.startsWith('-')).toBe(true);
      }
    }
  });

  it('creates a session with --session-id when there is nothing to resume', () => {
    expect(valueOf(args, '--session-id')).toBe(invocation.newSessionId);
    expect(args).not.toContain('--resume');
  });

  it('continues with --resume, never a second --session-id', () => {
    // Reusing --session-id fails outright: "Session ID <uuid> is already in use".
    const built = buildArgs({ ...invocation, resumeSessionId: 'sess-9' });
    expect(valueOf(built, '--resume')).toBe('sess-9');
    expect(built).not.toContain('--session-id');
  });

  it('never passes --fork-session, which would mint a new id every turn', () => {
    expect(buildArgs({ ...invocation, resumeSessionId: 'sess-9' })).not.toContain('--fork-session');
  });

  it('never uses the directory-scoped --continue', () => {
    expect(args).not.toContain('--continue');
    expect(args).not.toContain('-c');
  });

  it('passes the appended system prompt only when it has content', () => {
    expect(args).not.toContain('--append-system-prompt');
    expect(valueOf(buildArgs({ ...invocation, systemPromptAppend: 'BE BRIEF' }), '--append-system-prompt')).toBe(
      'BE BRIEF',
    );
    expect(buildArgs({ ...invocation, systemPromptAppend: '   ' })).not.toContain(
      '--append-system-prompt',
    );
  });

  it('passes the optional ceilings only when set', () => {
    expect(args).not.toContain('--max-turns');
    expect(args).not.toContain('--max-budget-usd');
    const bounded = buildArgs({ ...invocation, maxTurns: 12, maxBudgetUsd: 0.5 });
    expect(valueOf(bounded, '--max-turns')).toBe('12');
    expect(valueOf(bounded, '--max-budget-usd')).toBe('0.5');
  });

  it('switches to streaming input only for the persistent runner', () => {
    expect(args).not.toContain('--input-format');
    expect(valueOf(buildArgs({ ...invocation, streamInput: true }), '--input-format')).toBe(
      'stream-json',
    );
  });
});

describe('buildEnv', () => {
  const env = buildEnv(invocation, { EXISTING: 'kept' });

  it('keeps the parent environment', () => {
    expect(env['EXISTING']).toBe('kept');
  });

  it('gives the guard the roots, the allowlist and the deny globs', () => {
    expect(env[GUARD_ENV.roots]).toBe(['/srv/app', '/srv/lib'].join(path.delimiter));
    expect(env[GUARD_ENV.allowedTools]).toBe(toolListArg(READONLY_TOOLS));
    expect(env[GUARD_ENV.denyGlobs]).toContain('~/.ssh/**');
    expect(env[GUARD_ENV.policy]).toBe('readonly');
    expect(env[GUARD_ENV.runId]).toBe('run-1');
  });

  it('merges contact deny globs on top of the always-denied floor', () => {
    const withGlobs = buildEnv({ ...invocation, denyGlobs: ['**/private/**'] }, {});
    expect(withGlobs[GUARD_ENV.denyGlobs]).toContain('**/private/**');
    expect(withGlobs[GUARD_ENV.denyGlobs]).toContain('~/.ssh/**');
  });
});

describe('streamInputLine', () => {
  it('produces one newline-terminated NDJSON user turn', () => {
    const line = streamInputLine('what changed yesterday?');
    expect(line.endsWith('\n')).toBe(true);
    expect(JSON.parse(line)).toEqual({
      type: 'user',
      message: { role: 'user', content: 'what changed yesterday?' },
    });
  });

  it('escapes newlines so one turn stays one line', () => {
    const line = streamInputLine('line one\nline two');
    expect(line.split('\n').filter((s) => s !== '')).toHaveLength(1);
  });
});
