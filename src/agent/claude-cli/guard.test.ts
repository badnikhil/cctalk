import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FULL_TOOLS, GUARD_ENV, READONLY_TOOLS, toolListArg } from '../policy.js';
import { resolveGuardPath } from './args.js';

/**
 * Tests for `hooks/guard.mjs`, run by **spawning the real file** rather than
 * importing its internals.
 *
 * That is deliberate: the guard's contract is a wire protocol (JSON on stdin,
 * JSON on stdout, exit 0) plus an environment contract, and a unit test of an
 * exported helper would pass while the deployed artifact was broken. These
 * tests exercise exactly what Claude Code will execute.
 *
 * The allowlist comes from `READONLY_TOOLS` in `policy.ts`, so if the two ever
 * drift apart these tests fail — that is the anti-drift mechanism the single
 * source of truth relies on.
 */

const guardPath = resolveGuardPath();

let dir: string;
let root: string;
let outside: string;
let home: string;

beforeAll(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cctalk-guard-')));
  root = path.join(dir, 'root');
  outside = path.join(dir, 'outside');
  home = path.join(dir, 'home');

  fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });

  fs.writeFileSync(path.join(root, 'sub', 'a.txt'), 'hello\n');
  fs.writeFileSync(path.join(root, '.env'), 'SECRET=1\n');
  fs.writeFileSync(path.join(root, 'server.key'), 'key\n');
  fs.writeFileSync(path.join(root, 'credentials.json'), '{}\n');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'nope\n');
  fs.writeFileSync(path.join(home, '.ssh', 'id_rsa'), 'private\n');

  // A directory symlink out of the tree, and a *file* symlink out of the tree
  // wearing an innocent name.
  fs.symlinkSync(outside, path.join(root, 'escape'));
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'notes.txt'));
  // A symlink to a real system directory, for the classic symlink + `..` trick.
  fs.symlinkSync('/etc', path.join(root, 'etclink'));
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

interface Decision {
  allowed: boolean;
  reason: string;
  stdout: string;
  stderr: string;
  status: number | null;
}

function runGuard(payload: unknown, envOverrides: Record<string, string | undefined> = {}): Decision {
  const env: Record<string, string> = {
    PATH: process.env['PATH'] ?? '',
    HOME: home,
    [GUARD_ENV.roots]: root,
    [GUARD_ENV.allowedTools]: toolListArg(READONLY_TOOLS),
    [GUARD_ENV.denyGlobs]: [
      '**/.env*',
      '**/*.key',
      '**/*.pem',
      '**/id_rsa*',
      '**/.git/config',
      '**/credentials*',
    ].join(path.delimiter),
    [GUARD_ENV.policy]: 'readonly',
  };
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }

  const input = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const proc = spawnSync(process.execPath, [guardPath], { input, env, encoding: 'utf8' });

  const stdout = proc.stdout ?? '';
  let reason = '';
  if (stdout.trim() !== '') {
    const parsed: unknown = JSON.parse(stdout);
    const hook = (parsed as { hookSpecificOutput?: Record<string, unknown> }).hookSpecificOutput;
    expect(hook?.['hookEventName']).toBe('PreToolUse');
    expect(hook?.['permissionDecision']).toBe('deny');
    reason = String(hook?.['permissionDecisionReason'] ?? '');
  }

  return {
    allowed: stdout.trim() === '',
    reason,
    stdout,
    stderr: proc.stderr ?? '',
    status: proc.status,
  };
}

function call(toolName: string, toolInput: unknown, extra: Record<string, unknown> = {}): unknown {
  return {
    session_id: 'sess-1',
    transcript_path: '/dev/null',
    cwd: root,
    prompt_id: 'p1',
    permission_mode: 'dontAsk',
    hook_event_name: 'PreToolUse',
    tool_name: toolName,
    tool_input: toolInput,
    tool_use_id: 'toolu_1',
    ...extra,
  };
}

// ---------------------------------------------------------------------------

describe('protocol', () => {
  it('always exits 0, so the CLI reads the JSON decision rather than an error', () => {
    expect(runGuard(call('Read', { file_path: path.join(root, 'sub/a.txt') })).status).toBe(0);
    expect(runGuard(call('Bash', { command: 'ls' })).status).toBe(0);
  });

  it('allows by printing nothing, so the CLI keeps its own permission checks', () => {
    // Printing permissionDecision:"allow" would OVERRIDE --disallowedTools and
    // collapse four defence layers into one. The guard only ever subtracts.
    const decision = runGuard(call('Read', { file_path: path.join(root, 'sub/a.txt') }));
    expect(decision.stdout).toBe('');
    expect(decision.allowed).toBe(true);
  });

  it('logs every denial as one JSON line on stderr', () => {
    const decision = runGuard(call('Bash', { command: 'ls' }));
    const lines = decision.stderr.trim().split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
    const line: unknown = JSON.parse(lines[0] ?? '');
    expect(line).toMatchObject({ src: 'cctalk-guard', decision: 'deny', tool: 'Bash' });
  });

  it('stays silent on stderr for an allow unless asked to be verbose', () => {
    const payload = call('Read', { file_path: path.join(root, 'sub/a.txt') });
    expect(runGuard(payload).stderr.trim()).toBe('');
    expect(runGuard(payload, { [GUARD_ENV.verbose]: '1' }).stderr).toContain('"decision":"allow"');
  });

  it('appends decisions to the audit file when one is configured', () => {
    // The CLI does not forward hook stderr to its own stderr, so the daemon
    // needs a file it can read.
    const logFile = path.join(dir, 'guard.jsonl');
    runGuard(call('Bash', { command: 'ls' }), { [GUARD_ENV.logFile]: logFile });
    runGuard(call('Write', { file_path: 'x' }), { [GUARD_ENV.logFile]: logFile });
    const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({ decision: 'deny', tool: 'Bash' });
  });
});

// ---------------------------------------------------------------------------

describe('tool allowlist', () => {
  it.each([...READONLY_TOOLS])('allows %s', (tool) => {
    // Path-carrying tools get a legitimate in-root path; the rest need none.
    const input =
      tool === 'Read'
        ? { file_path: path.join(root, 'sub/a.txt') }
        : tool === 'NotebookRead'
          ? { notebook_path: path.join(root, 'sub/a.txt') }
          : {};
    expect(runGuard(call(tool, input)).allowed).toBe(true);
  });

  it.each(['Bash', 'Write', 'Edit', 'NotebookEdit', 'WebFetch', 'Task', 'Skill', 'WebSearch'])(
    'denies %s',
    (tool) => {
      const decision = runGuard(call(tool, {}));
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toContain('not permitted');
    },
  );

  it('denies a tool nobody has heard of yet', () => {
    expect(runGuard(call('SomeFutureTool', {})).allowed).toBe(false);
  });

  it('denies everything when the allowlist env is missing', () => {
    const decision = runGuard(call('Read', { file_path: path.join(root, 'sub/a.txt') }), {
      [GUARD_ENV.allowedTools]: undefined,
    });
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain('CCTALK_ALLOWED_TOOLS');
  });

  it('denies everything when the allowlist env is empty', () => {
    expect(runGuard(call('Read', {}), { [GUARD_ENV.allowedTools]: '   ' }).allowed).toBe(false);
  });
});

// ---------------------------------------------------------------------------

describe('path containment', () => {
  it('allows a file inside a root', () => {
    expect(runGuard(call('Read', { file_path: path.join(root, 'sub/a.txt') })).allowed).toBe(true);
  });

  it('allows a relative path inside a root', () => {
    expect(runGuard(call('Read', { file_path: 'sub/a.txt' })).allowed).toBe(true);
  });

  it('allows a second configured root', () => {
    const second = path.join(dir, 'root2');
    fs.mkdirSync(second, { recursive: true });
    fs.writeFileSync(path.join(second, 'b.txt'), 'b\n');
    const decision = runGuard(call('Read', { file_path: path.join(second, 'b.txt') }), {
      [GUARD_ENV.roots]: [root, second].join(path.delimiter),
    });
    expect(decision.allowed).toBe(true);
  });

  it('denies an absolute path outside the roots', () => {
    const decision = runGuard(call('Read', { file_path: '/etc/passwd' }));
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/outside the directories/);
  });

  it('denies `..` traversal', () => {
    expect(runGuard(call('Read', { file_path: '../outside/secret.txt' })).allowed).toBe(false);
    expect(
      runGuard(call('Read', { file_path: path.join(root, '../outside/secret.txt') })).allowed,
    ).toBe(false);
  });

  it('denies `..` through path components that do not exist', () => {
    expect(
      runGuard(call('Read', { file_path: `${root}/nope/../../outside/secret.txt` })).allowed,
    ).toBe(false);
  });

  it('denies a symlinked directory that leaves the tree', () => {
    expect(runGuard(call('Read', { file_path: `${root}/escape/secret.txt` })).allowed).toBe(false);
  });

  it('denies a symlinked FILE that leaves the tree, however innocent its name', () => {
    expect(runGuard(call('Read', { file_path: `${root}/notes.txt` })).allowed).toBe(false);
  });

  it('denies the symlink + `..` escape', () => {
    // The one that breaks naive guards: fs.realpathSync (the JS one) collapses
    // `..` lexically BEFORE following symlinks and reports ENOENT here, while
    // the kernel — and therefore the Read tool — happily opens /etc/passwd.
    // Only fs.realpathSync.native reproduces the kernel.
    expect(runGuard(call('Read', { file_path: `${root}/etclink/../etc/passwd` })).allowed).toBe(
      false,
    );
    expect(runGuard(call('Read', { file_path: `${root}/etclink/passwd` })).allowed).toBe(false);
    expect(runGuard(call('Read', { file_path: 'etclink/../etc/passwd' })).allowed).toBe(false);
  });

  it('denies everything when the roots env is missing or empty', () => {
    for (const roots of [undefined, '', '   ']) {
      const decision = runGuard(call('Read', { file_path: path.join(root, 'sub/a.txt') }), {
        [GUARD_ENV.roots]: roots,
      });
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toContain('CCTALK_ROOTS');
    }
  });

  it('denies when a configured root does not exist, rather than ignoring it', () => {
    const decision = runGuard(call('Read', { file_path: path.join(root, 'sub/a.txt') }), {
      [GUARD_ENV.roots]: path.join(dir, 'does-not-exist'),
    });
    expect(decision.allowed).toBe(false);
  });

  it('denies a relative root, which could not be judged safely', () => {
    const decision = runGuard(call('Read', { file_path: 'sub/a.txt' }), {
      [GUARD_ENV.roots]: 'relative/path',
    });
    expect(decision.allowed).toBe(false);
  });

  it('denies every call in a run whose cwd is outside the roots', () => {
    // Otherwise the guard resolves `passwd` to <root>/passwd while the tool
    // opens /etc/passwd — the disagreement IS the exploit.
    const decision = runGuard(call('Read', { file_path: 'passwd' }, { cwd: '/etc' }));
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/working directory/);
  });
});

// ---------------------------------------------------------------------------

describe('deny globs', () => {
  it.each([
    ['.env', '.env'],
    ['.env.local', '.env.local'],
    ['server.key', '*.key'],
    ['credentials.json', 'credentials*'],
  ])('denies %s inside an allowed root', (name, _pattern) => {
    const target = path.join(root, name);
    if (!fs.existsSync(target)) fs.writeFileSync(target, 'x\n');
    const decision = runGuard(call('Read', { file_path: target }));
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/denied pattern/);
  });

  it('denies a nested .env', () => {
    const nested = path.join(root, 'sub', '.env.production');
    fs.writeFileSync(nested, 'x\n');
    expect(runGuard(call('Read', { file_path: nested })).allowed).toBe(false);
  });

  it('denies .git/config', () => {
    fs.mkdirSync(path.join(root, '.git'), { recursive: true });
    fs.writeFileSync(path.join(root, '.git', 'config'), '[core]\n');
    expect(runGuard(call('Read', { file_path: path.join(root, '.git/config') })).allowed).toBe(
      false,
    );
  });

  it('does not deny an innocent neighbour of a denied pattern', () => {
    const target = path.join(root, 'sub', 'environment.md');
    fs.writeFileSync(target, 'x\n');
    expect(runGuard(call('Read', { file_path: target })).allowed).toBe(true);
  });

  it.each(['.ssh/id_rsa', '.claude/settings.json'])(
    'denies ~/%s even with no deny globs configured at all',
    (relative) => {
      // The hardcoded floor: an empty or tampered environment must not open
      // credential directories.
      const decision = runGuard(call('Read', { file_path: path.join(home, relative) }), {
        [GUARD_ENV.denyGlobs]: undefined,
        [GUARD_ENV.roots]: [root, home].join(path.delimiter),
      });
      expect(decision.allowed).toBe(false);
      expect(decision.reason).toMatch(/denied pattern/);
    },
  );

  it('denies a home directory that is itself inside an allowed root', () => {
    const decision = runGuard(call('Read', { file_path: path.join(home, '.ssh', 'id_rsa') }), {
      [GUARD_ENV.roots]: dir,
    });
    expect(decision.allowed).toBe(false);
  });
});

// ---------------------------------------------------------------------------

describe('glob-shaped arguments', () => {
  it('allows an ordinary glob anchored in the tree', () => {
    expect(runGuard(call('Glob', { pattern: '**/*.ts' })).allowed).toBe(true);
    expect(runGuard(call('Glob', { pattern: 'src/**/*.ts' })).allowed).toBe(true);
  });

  it('denies an absolute glob outside the roots', () => {
    expect(runGuard(call('Glob', { pattern: '/etc/**' })).allowed).toBe(false);
  });

  it('denies a glob that climbs out with `..`', () => {
    expect(runGuard(call('Glob', { pattern: '../../**/*' })).allowed).toBe(false);
  });

  it('denies a glob anchored at the home directory', () => {
    expect(runGuard(call('Glob', { pattern: '~/.ssh/*' })).allowed).toBe(false);
  });

  it('checks the search directory of a Grep', () => {
    expect(runGuard(call('Grep', { pattern: 'x', path: '/etc' })).allowed).toBe(false);
    expect(runGuard(call('Grep', { pattern: 'x', path: path.join(root, 'sub') })).allowed).toBe(
      true,
    );
  });

  it('does not mistake a Grep regex for a path', () => {
    expect(runGuard(call('Grep', { pattern: 'foo|bar.*baz' })).allowed).toBe(true);
  });
});

// ---------------------------------------------------------------------------

describe('malformed input fails closed', () => {
  it.each([
    ['empty stdin', ''],
    ['whitespace', '   \n'],
    ['not json', 'hello there'],
    ['truncated json', '{"tool_name": "Read"'],
    ['a JSON array', '[]'],
    ['a JSON string', '"Read"'],
    ['null', 'null'],
    ['a number', '42'],
  ])('denies %s', (_label, raw) => {
    expect(runGuard(raw).allowed).toBe(false);
  });

  it('denies a payload with no tool_name', () => {
    expect(runGuard({ hook_event_name: 'PreToolUse', tool_input: {} }).allowed).toBe(false);
  });

  it('denies a non-string tool_name', () => {
    expect(
      runGuard({ hook_event_name: 'PreToolUse', tool_name: 42, tool_input: {} }).allowed,
    ).toBe(false);
  });

  it('denies a payload for a different hook event', () => {
    const decision = runGuard(
      call('Read', { file_path: path.join(root, 'sub/a.txt') }, { hook_event_name: 'PostToolUse' }),
    );
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/unexpected hook event/);
  });

  it('denies a Read with no file_path, rather than waving through what it cannot inspect', () => {
    expect(runGuard(call('Read', {})).allowed).toBe(false);
    expect(runGuard(call('Read', { file_path: 42 })).allowed).toBe(false);
    expect(runGuard(call('Read', null)).allowed).toBe(false);
  });

  it('finds paths nested inside an unexpected tool_input shape', () => {
    const decision = runGuard(
      call('Grep', { options: { nested: { path: '/etc' } }, pattern: 'x' }),
    );
    expect(decision.allowed).toBe(false);
  });

  it('survives a deeply nested payload without hanging', () => {
    let nested: Record<string, unknown> = { path: '/etc' };
    for (let i = 0; i < 200; i += 1) nested = { inner: nested };
    const decision = runGuard(call('Grep', { ...nested, pattern: 'x' }));
    expect(decision.status).toBe(0);
  });

  it('denies an oversized payload instead of buffering it', () => {
    const decision = runGuard(
      call('Read', { file_path: path.join(root, 'sub/a.txt'), junk: 'x'.repeat(5 * 1024 * 1024) }),
    );
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/exceeded/);
  });
});

// ---------------------------------------------------------------------------
// ADR-035 — the `full` policy
// ---------------------------------------------------------------------------

/**
 * Run the guard as the `full` preset configures it: the wide tool list and
 * `CCTALK_ENFORCE_PATHS=0`.
 */
function runFull(payload: unknown, envOverrides: Record<string, string | undefined> = {}): Decision {
  return runGuard(payload, {
    [GUARD_ENV.allowedTools]: toolListArg(FULL_TOOLS),
    [GUARD_ENV.enforcePaths]: '0',
    [GUARD_ENV.policy]: 'full',
    ...envOverrides,
  });
}

/**
 * The half of the guard that does NOT change with the policy.
 *
 * The owner asked for full permissions and for secrets to stay blocked anyway.
 * These run the identical payload under both presets and require the same
 * verdict, so "readonly is the strict one and full is the lax one" can never
 * become quietly true of the deny globs.
 */
describe('secrets are denied under BOTH policies', () => {
  // The paths are built lazily: `root`/`home` only exist after `beforeAll`.
  const secrets: Array<[string, () => string]> = [
    ['.env', () => path.join(root, '.env')],
    ['*.key', () => path.join(root, 'server.key')],
    ['credentials*', () => path.join(root, 'credentials.json')],
    ['~/.ssh', () => path.join(home, '.ssh', 'id_rsa')],
  ];

  for (const [label, file] of secrets) {
    it(`denies Read of ${label} under readonly and under full`, () => {
      const ro = runGuard(call('Read', { file_path: file() }));
      const full = runFull(call('Read', { file_path: file() }));
      expect(ro.allowed).toBe(false);
      expect(full.allowed).toBe(false);
      expect(full.reason).toMatch(/blocked|denied pattern|never readable/i);
    });
  }

  it('denies WRITING to a secret under full, not just reading it', () => {
    // `full` grants Write. Overwriting `.env` is as much a secret operation as
    // reading it, and the deny glob covers the path whichever tool names it.
    const decision = runFull(call('Write', { file_path: path.join(root, '.env'), content: 'x' }));
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain('**/.env*');
  });

  it('denies Edit of a secret under full', () => {
    const decision = runFull(
      call('Edit', { file_path: path.join(root, 'server.key'), old_string: 'k', new_string: 'j' }),
    );
    expect(decision.allowed).toBe(false);
  });

  it('hands the same glob list to both, so neither is the lenient one', () => {
    // A structural check on top of the behavioural ones: the deny globs come
    // from the environment, and `policyEnv` builds it identically either way.
    const file = path.join(root, '.env');
    expect(runGuard(call('Read', { file_path: file })).reason).toContain('**/.env*');
    expect(runFull(call('Read', { file_path: file })).reason).toContain('**/.env*');
  });
});

describe('full: paths are not confined, and that is the point', () => {
  it('allows a Read outside the roots', () => {
    expect(runFull(call('Read', { file_path: path.join(outside, 'secret.txt') })).allowed).toBe(true);
  });

  it('allows a Write outside the roots', () => {
    expect(
      runFull(call('Write', { file_path: path.join(outside, 'new.txt'), content: 'x' })).allowed,
    ).toBe(true);
  });

  it('allows a cwd outside the roots instead of denying every call', () => {
    expect(
      runFull(call('Read', { file_path: path.join(outside, 'secret.txt') }, { cwd: outside })).allowed,
    ).toBe(true);
  });

  it('but readonly still denies every one of those (regression)', () => {
    expect(runGuard(call('Read', { file_path: path.join(outside, 'secret.txt') })).allowed).toBe(false);
    expect(
      runGuard(call('Read', { file_path: path.join(root, 'sub/a.txt') }, { cwd: outside })).allowed,
    ).toBe(false);
  });

  it('still denies a tool that is not in the allowlist', () => {
    // `full` is wide, not unlimited: Task, Skill, Cron*, SendMessage are absent
    // from FULL_TOOLS and the guard is the layer that says so out loud.
    const decision = runFull(call('Task', { prompt: 'do a thing' }));
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain('not permitted under the "full" policy');
  });

  it('fails closed when CCTALK_ENFORCE_PATHS is absent, not open', () => {
    // The variable that opens the guard must be the one whose absence is safe.
    const decision = runGuard(call('Read', { file_path: path.join(outside, 'secret.txt') }), {
      [GUARD_ENV.allowedTools]: toolListArg(FULL_TOOLS),
      [GUARD_ENV.enforcePaths]: undefined,
    });
    expect(decision.allowed).toBe(false);
  });

  it('treats any value other than the exact string "0" as "enforce"', () => {
    for (const value of ['', 'false', 'no', '00', 'off']) {
      const decision = runGuard(call('Read', { file_path: path.join(outside, 'secret.txt') }), {
        [GUARD_ENV.allowedTools]: toolListArg(FULL_TOOLS),
        [GUARD_ENV.enforcePaths]: value,
      });
      expect(decision.allowed, `CCTALK_ENFORCE_PATHS=${JSON.stringify(value)}`).toBe(false);
    }
  });
});

/**
 * Bash inspection — best effort, and the tests say so.
 *
 * These assert what the check DOES catch (a command that plainly names a denied
 * path) and, just as deliberately, record what it does not. The second group is
 * not a list of bugs to fix: a shell assembles its arguments at runtime, so no
 * static reading of the command text can be complete. They exist so that nobody
 * reads the first group and concludes the guard is a boundary under `full`.
 */
describe('full: Bash commands are inspected, and the inspection is not a boundary', () => {
  it('denies the obvious thing: cat .env', () => {
    const decision = runFull(call('Bash', { command: 'cat .env' }));
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain('**/.env*');
  });

  it('denies an absolute path to a credential file', () => {
    expect(runFull(call('Bash', { command: `cat ${path.join(home, '.ssh', 'id_rsa')}` })).allowed).toBe(
      false,
    );
  });

  it('denies it through a redirect, a pipe and a subshell', () => {
    for (const command of [
      'base64 < .env',
      'cat .env | head -1',
      '(cat ./.env)',
      'grep -r X ../root/.env',
    ]) {
      expect(runFull(call('Bash', { command })).allowed, command).toBe(false);
    }
  });

  it('allows ordinary commands, including ones that merely mention a word', () => {
    for (const command of [
      'ls -la',
      'npm test',
      'git log --oneline -5',
      'grep -rn credentials src/',
      'echo "no secrets here"',
    ]) {
      expect(runFull(call('Bash', { command })).allowed, command).toBe(true);
    }
  });

  /**
   * DOCUMENTED HOLES. Each of these reaches a denied file and the guard allows
   * the call. That is the honest scope of the check — see the header of
   * `hooks/guard.mjs`. Do not "fix" one of these and call the result a
   * boundary; the next encoding is always available.
   */
  it('does NOT stop a command that hides the path — this is expected, not a bug', () => {
    for (const command of [
      'f=.en; cat "${f}v"',
      'cat $(echo LmVudgo= | base64 -d)',
      'python3 -c "print(open(chr(46)+chr(101)+chr(110)+chr(118)).read())"',
    ]) {
      expect(runFull(call('Bash', { command })).allowed, command).toBe(true);
    }
  });
});

describe('a path-enforcing policy is not allowed a shell at all', () => {
  it('denies a shell command outright when containment is promised', () => {
    // Nothing configures this combination today. The check exists so that
    // adding one produces a refusal rather than an unenforceable promise.
    const decision = runGuard(call('Bash', { command: 'ls' }), {
      [GUARD_ENV.allowedTools]: toolListArg([...READONLY_TOOLS, 'Bash']),
    });
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/cannot be confined/i);
  });
});
