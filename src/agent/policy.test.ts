import { describe, expect, it } from 'vitest';

import {
  ALWAYS_DENIED_GLOBS,
  DEFAULT_DENY_GLOBS,
  FULL_DENIED_TOOLS,
  FULL_TOOLS,
  GUARD_ENV,
  POLICY_PRESETS,
  PolicyError,
  READONLY_DENIED_TOOLS,
  READONLY_TOOLS,
  getPolicy,
  policyEnv,
  policyFlags,
  policyNames,
  toolListArg,
} from './policy.js';

describe('policy presets', () => {
  it('ships readonly', () => {
    expect(policyNames()).toContain('readonly');
    expect(getPolicy('readonly').name).toBe('readonly');
  });

  it('ships full', () => {
    expect(policyNames()).toContain('full');
    expect(getPolicy('full').name).toBe('full');
  });

  it('throws on an unknown policy rather than defaulting', () => {
    // Defaulting here would silently run a contact under a policy nobody chose.
    expect(() => getPolicy('readwrite')).toThrow(PolicyError);
    expect(() => getPolicy('readwrite')).toThrow(/unknown permission policy "readwrite"/);
    // The message names what IS available, so a typo is self-correcting.
    expect(() => getPolicy('readwrite')).toThrow(/full, readonly/);
  });

  it('is a frozen data table, so adding a preset is a data change', () => {
    expect(Object.isFrozen(POLICY_PRESETS)).toBe(true);
    expect(Object.isFrozen(POLICY_PRESETS['readonly'])).toBe(true);
    expect(Object.isFrozen(POLICY_PRESETS['full'])).toBe(true);
    expect(Object.isFrozen(READONLY_TOOLS)).toBe(true);
    expect(Object.isFrozen(FULL_TOOLS)).toBe(true);
  });
});

describe('readonly flags', () => {
  const flags = policyFlags(getPolicy('readonly'));

  it('yields exactly the briefed permission mode and tool lists', () => {
    expect(flags).toEqual(
      expect.arrayContaining([
        '--permission-mode',
        'dontAsk',
        '--allowedTools',
        'Read Glob Grep NotebookRead TodoWrite',
        '--disallowedTools',
        'Write Edit NotebookEdit Bash WebFetch',
      ]),
    );
  });

  it('pairs every flag with its value', () => {
    expect(flags[flags.indexOf('--permission-mode') + 1]).toBe('dontAsk');
    expect(flags[flags.indexOf('--allowedTools') + 1]).toBe(toolListArg(READONLY_TOOLS));
    expect(flags[flags.indexOf('--disallowedTools') + 1]).toBe(toolListArg(READONLY_DENIED_TOOLS));
  });

  it('also restricts the available tool set, not just permission to use it', () => {
    // Without --tools the process still has Task, Skill, WebSearch, Cron*,
    // SendMessage and the worktree tools attached; the guard would deny them,
    // but not offering them at all is a much smaller surface.
    expect(flags[flags.indexOf('--tools') + 1]).toBe(toolListArg(READONLY_TOOLS));
  });

  it('never allows a writing or executing tool', () => {
    for (const tool of ['Write', 'Edit', 'NotebookEdit', 'Bash', 'WebFetch', 'Task', 'Skill']) {
      expect(READONLY_TOOLS).not.toContain(tool);
    }
  });

  it('keeps every tool list in a single argv token, because the flags are variadic', () => {
    // "--allowedTools Read Glob" would make the parser eat the next argument.
    for (const flag of ['--tools', '--allowedTools', '--disallowedTools']) {
      const value = flags[flags.indexOf(flag) + 1];
      expect(value).toBeTypeOf('string');
      expect(value?.startsWith('-')).toBe(false);
    }
  });
});

/**
 * `full` — ADR-035. The owner asked for ordinary Claude Code, having found that
 * the bridge "cant even access internet". These tests pin what that grant is,
 * because widening it further is a decision somebody should have to make on
 * purpose rather than by editing a list.
 */
describe('full', () => {
  const full = getPolicy('full');
  const flags = policyFlags(full);

  it('grants shell, writes and the internet', () => {
    for (const tool of ['Bash', 'Write', 'Edit', 'NotebookEdit', 'WebSearch', 'WebFetch']) {
      expect(FULL_TOOLS).toContain(tool);
    }
  });

  it('keeps everything readonly had', () => {
    for (const tool of READONLY_TOOLS) expect(FULL_TOOLS).toContain(tool);
  });

  it('still withholds the tools that would escape the bridge', () => {
    // Task subagents do not inherit this argv; SendMessage messages people as
    // the owner; Cron* schedules work outside every limit here. ADR-014
    // measured all of them being offered when --tools was omitted.
    for (const tool of ['Task', 'Skill', 'CronCreate', 'SendMessage', 'EnterWorktree']) {
      expect(FULL_TOOLS).not.toContain(tool);
      expect(full.allowedTools).not.toContain(tool);
    }
    for (const tool of FULL_DENIED_TOOLS) expect(full.disallowedTools).toContain(tool);
  });

  it('uses a permission mode that cannot block on a prompt with no TTY', () => {
    // `dontAsk` denies anything not pre-approved instead of prompting for it,
    // and every tool the run is given IS pre-approved below — so the run is
    // unattended AND anything unlisted still fails closed. `bypassPermissions`
    // would also never prompt, but it approves everything and would make
    // --allowedTools (layer 2 of ADR-014) a no-op.
    expect(full.permissionMode).toBe('dontAsk');
    expect(full.allowedTools).toEqual(full.tools);
  });

  it('pairs every flag with its value and keeps each list in one argv token', () => {
    expect(flags[flags.indexOf('--permission-mode') + 1]).toBe('dontAsk');
    expect(flags[flags.indexOf('--tools') + 1]).toBe(toolListArg(FULL_TOOLS));
    expect(flags[flags.indexOf('--allowedTools') + 1]).toBe(toolListArg(FULL_TOOLS));
    expect(flags[flags.indexOf('--disallowedTools') + 1]).toBe(toolListArg(FULL_DENIED_TOOLS));
    for (const flag of ['--tools', '--allowedTools', '--disallowedTools']) {
      expect(flags[flags.indexOf(flag) + 1]?.startsWith('-')).toBe(false);
    }
  });

  it('does not confine paths, and says so to the guard', () => {
    expect(full.enforcePaths).toBe(false);
    expect(policyEnv({ policy: full, roots: ['/srv/a'] })[GUARD_ENV.enforcePaths]).toBe('0');
  });

  it('still hands the guard every deny glob — secrets are blocked in BOTH modes', () => {
    const globs = (policyEnv({ policy: full, roots: ['/srv/a'] }, ':')[GUARD_ENV.denyGlobs] ?? '').split(':');
    for (const always of ALWAYS_DENIED_GLOBS) expect(globs).toContain(always);
    for (const secret of DEFAULT_DENY_GLOBS) expect(globs).toContain(secret);
    // …and identically under readonly, so neither mode is the lenient one.
    const readonlyGlobs = (
      policyEnv({ policy: getPolicy('readonly'), roots: ['/srv/a'] }, ':')[GUARD_ENV.denyGlobs] ?? ''
    ).split(':');
    expect(globs).toEqual(readonlyGlobs);
  });
});

describe('readonly is unchanged by the arrival of full', () => {
  const readonly = getPolicy('readonly');

  it('grants exactly the five read-only tools and nothing else', () => {
    expect([...readonly.tools]).toEqual(['Read', 'Glob', 'Grep', 'NotebookRead', 'TodoWrite']);
    expect([...readonly.allowedTools]).toEqual([...readonly.tools]);
  });

  it('still names the dangerous five explicitly and still confines paths', () => {
    expect([...readonly.disallowedTools]).toEqual(['Write', 'Edit', 'NotebookEdit', 'Bash', 'WebFetch']);
    expect(readonly.enforcePaths).toBe(true);
    expect(readonly.permissionMode).toBe('dontAsk');
  });

  it('tells the guard to confine paths', () => {
    expect(policyEnv({ policy: readonly, roots: ['/srv/a'] })[GUARD_ENV.enforcePaths]).toBe('1');
  });

  it('shares not one tool with the four that full adds', () => {
    for (const tool of ['Bash', 'Write', 'Edit', 'NotebookEdit', 'WebSearch', 'WebFetch']) {
      expect(readonly.tools).not.toContain(tool);
      expect(readonly.allowedTools).not.toContain(tool);
    }
  });
});

describe('policyEnv', () => {
  const base = {
    policy: getPolicy('readonly'),
    roots: ['/srv/a', '/srv/b'],
  };

  it('hands the guard the same tool list the CLI got — one source of truth', () => {
    const env = policyEnv(base);
    expect(env[GUARD_ENV.allowedTools]).toBe(toolListArg(READONLY_TOOLS));
  });

  it('joins roots with the path delimiter', () => {
    expect(policyEnv(base, ':')[GUARD_ENV.roots]).toBe('/srv/a:/srv/b');
  });

  it('always includes the credential directories, whatever the contact configured', () => {
    const env = policyEnv({ ...base, denyGlobs: ['**/nothing'] }, ':');
    const globs = (env[GUARD_ENV.denyGlobs] ?? '').split(':');
    for (const always of ALWAYS_DENIED_GLOBS) expect(globs).toContain(always);
    expect(globs).toContain('**/nothing');
  });

  it('deduplicates globs', () => {
    const env = policyEnv({ ...base, denyGlobs: ['~/.ssh/**', '**/.env*'] }, ':');
    const globs = (env[GUARD_ENV.denyGlobs] ?? '').split(':');
    expect(globs.filter((g) => g === '~/.ssh/**')).toHaveLength(1);
  });

  it('omits optional keys when not asked for', () => {
    const env = policyEnv(base);
    expect(env[GUARD_ENV.runId]).toBeUndefined();
    expect(env[GUARD_ENV.verbose]).toBeUndefined();
    expect(env[GUARD_ENV.logFile]).toBeUndefined();
  });

  it('passes the audit sink through when given', () => {
    const env = policyEnv({ ...base, runId: 'r1', verbose: true, logFile: '/tmp/g.jsonl' });
    expect(env[GUARD_ENV.runId]).toBe('r1');
    expect(env[GUARD_ENV.verbose]).toBe('1');
    expect(env[GUARD_ENV.logFile]).toBe('/tmp/g.jsonl');
  });
});
