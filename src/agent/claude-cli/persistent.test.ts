import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import type { AgentEvent, AgentRequest } from '../AgentRunner.js';
import { GUARD_ENV } from '../policy.js';
import { resolveGuardPath } from './args.js';
import { childKeyFor, PersistentCliRunner } from './persistent.js';
import { createLogger } from '../../util/logger.js';

/**
 * `PersistentCliRunner` — the privilege-separation property (ADR-035/036).
 *
 * A child `claude` process has its permissions baked in at spawn: `--tools`,
 * `--allowedTools`, `--permission-mode` and the guard's whole environment are
 * argv and env, and nothing can re-scope them afterwards. So a `readonly` turn
 * handed to a child that was started for a `full` one would run with shell,
 * write and network access — a privilege escalation reachable from a chat
 * message, leaving no trace anywhere.
 *
 * Since ADR-036 that is a real configuration, not a thought experiment: the
 * shared owner session is one `session_id`, and two owners configured with
 * different policies both resume it.
 *
 * These tests spawn a **fake `claude`** that speaks the stream-json protocol and
 * records the argv and environment it was given, so the assertion is about what
 * the operating system was actually asked to run.
 */

const logger = createLogger({ level: 'silent', pretty: false });

let dir: string;
let root: string;
let binary: string;
let spawnLog: string;

interface SpawnRecord {
  argv: string[];
  policy: string;
  allowedTools: string;
  enforcePaths: string;
  pid: number;
}

beforeAll(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cctalk-persistent-')));
  root = path.join(dir, 'root');
  fs.mkdirSync(root, { recursive: true });
  spawnLog = path.join(dir, 'spawns.jsonl');
  binary = path.join(dir, 'fake-claude.mjs');

  // A fake `claude`: one NDJSON turn in on stdin, one init + one result out.
  // It appends a line to the spawn log so the test can see every process that
  // was actually started, and what it was started with.
  fs.writeFileSync(
    binary,
    `#!/usr/bin/env node
import fs from 'node:fs';

const argv = process.argv.slice(2);
const idx = (flag) => { const i = argv.indexOf(flag); return i === -1 ? undefined : argv[i + 1]; };
const sessionId = idx('--resume') ?? idx('--session-id') ?? 'unknown';

fs.appendFileSync(${JSON.stringify(spawnLog)}, JSON.stringify({
  argv,
  policy: process.env[${JSON.stringify(GUARD_ENV.policy)}] ?? '',
  allowedTools: process.env[${JSON.stringify(GUARD_ENV.allowedTools)}] ?? '',
  enforcePaths: process.env[${JSON.stringify(GUARD_ENV.enforcePaths)}] ?? '',
  pid: process.pid,
}) + '\\n');

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf('\\n')) !== -1) {
    const line = buffer.slice(0, nl);
    buffer = buffer.slice(nl + 1);
    if (line.trim() === '') continue;
    process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId }) + '\\n');
    process.stdout.write(JSON.stringify({
      type: 'result', subtype: 'success', is_error: false,
      session_id: sessionId, result: 'ok', num_turns: 1,
    }) + '\\n');
  }
});
`,
    { mode: 0o755 },
  );
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  fs.writeFileSync(spawnLog, '');
});

function spawns(): SpawnRecord[] {
  const raw = fs.readFileSync(spawnLog, 'utf8').trim();
  if (raw === '') return [];
  return raw.split('\n').map((line) => JSON.parse(line) as SpawnRecord);
}

function makeRunner(): PersistentCliRunner {
  // `binary` is an executable `.mjs` with a node shebang, so the runner spawns
  // it exactly the way it spawns the real CLI — same argv, same environment,
  // same stdio wiring. Nothing about the code under test is stubbed.
  return new PersistentCliRunner({
    binary,
    model: 'sonnet',
    timeoutMs: 15_000,
    logger,
    guardPath: resolveGuardPath(),
  });
}

async function turn(
  runner: PersistentCliRunner,
  req: Omit<AgentRequest, 'cwd' | 'roots'>,
): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  const controller = new AbortController();
  for await (const event of runner.run({ ...req, cwd: root, roots: [root] }, controller.signal)) {
    events.push(event);
  }
  return events;
}

// ---------------------------------------------------------------------------

describe('childKeyFor', () => {
  it('separates two policies on one session id', () => {
    expect(childKeyFor('full', 'S')).not.toBe(childKeyFor('readonly', 'S'));
  });

  it('separates two session ids on one policy', () => {
    expect(childKeyFor('full', 'A')).not.toBe(childKeyFor('full', 'B'));
  });

  it('cannot be confused by a policy name that runs into the session id', () => {
    // The separator is NUL, which neither a preset name nor a UUID contains,
    // so no concatenation of one pair can spell another.
    expect(childKeyFor('full', 'ab')).not.toBe(childKeyFor('fullab', ''));
    expect(childKeyFor('read', 'only-S')).not.toBe(childKeyFor('readonly', '-S'));
  });
});

describe('a child is never reused across policies', () => {
  it('reuses the child for a second turn under the SAME policy', async () => {
    const runner = makeRunner();
    try {
      await turn(runner, { prompt: 'one', policy: 'full', sessionId: 'S' });
      await turn(runner, { prompt: 'two', policy: 'full', sessionId: 'S' });
    } finally {
      runner.dispose();
    }
    // The whole point of the persistent runner: one process, two turns.
    expect(spawns()).toHaveLength(1);
  });

  /**
   * THE privilege-escalation test. Same session id, different policy: the
   * readonly turn must not be executed by the process that was started with
   * shell, write and network access.
   */
  it('spawns a fresh child when the policy changes on the same session id', async () => {
    const runner = makeRunner();
    try {
      await turn(runner, { prompt: 'as the owner', policy: 'full', sessionId: 'S' });
      await turn(runner, { prompt: 'as the guest', policy: 'readonly', sessionId: 'S' });
    } finally {
      runner.dispose();
    }

    const started = spawns();
    expect(started).toHaveLength(2);
    expect(started[0]?.pid).not.toBe(started[1]?.pid);

    // Each process got exactly its own policy's permissions — not the other's.
    expect(started[0]?.policy).toBe('full');
    expect(started[1]?.policy).toBe('readonly');
    expect(started[0]?.allowedTools).toContain('Bash');
    expect(started[1]?.allowedTools).not.toContain('Bash');
    expect(started[0]?.enforcePaths).toBe('0');
    expect(started[1]?.enforcePaths).toBe('1');

    // And in argv, not only in the guard's environment: the readonly process
    // was never even offered the tools, and the full one was.
    const toolsOf = (record: SpawnRecord | undefined): string =>
      record?.argv[record.argv.indexOf('--tools') + 1] ?? '';
    expect(toolsOf(started[0])).toContain('Bash');
    expect(toolsOf(started[0])).toContain('WebFetch');
    expect(toolsOf(started[1])).not.toContain('Bash');
    expect(toolsOf(started[1])).not.toContain('WebFetch');
  });

  it('does not let a readonly turn inherit a full child even after several turns', async () => {
    const runner = makeRunner();
    try {
      await turn(runner, { prompt: 'a', policy: 'full', sessionId: 'S' });
      await turn(runner, { prompt: 'b', policy: 'full', sessionId: 'S' });
      await turn(runner, { prompt: 'c', policy: 'readonly', sessionId: 'S' });
    } finally {
      runner.dispose();
    }

    const started = spawns();
    expect(started.map((s) => s.policy)).toEqual(['full', 'readonly']);
    // Every process that ever ran a turn had one policy for its whole life.
    for (const record of started) {
      const hasBash = record.allowedTools.includes('Bash');
      expect(hasBash).toBe(record.policy === 'full');
    }
  });

  it('keeps two policies alive side by side without either serving the other', async () => {
    const runner = makeRunner();
    try {
      await turn(runner, { prompt: 'owner 1', policy: 'full', sessionId: 'S' });
      await turn(runner, { prompt: 'guest 1', policy: 'readonly', sessionId: 'S' });
      await turn(runner, { prompt: 'owner 2', policy: 'full', sessionId: 'S' });
      await turn(runner, { prompt: 'guest 2', policy: 'readonly', sessionId: 'S' });
    } finally {
      runner.dispose();
    }
    // Two processes total: each policy kept its own, and neither was evicted by
    // the other. Four spawns would mean thrashing; one would mean escalation.
    expect(spawns()).toHaveLength(2);
    expect(spawns().map((s) => s.policy).sort()).toEqual(['full', 'readonly']);
  });

  it('refuses an unknown policy without spawning anything', async () => {
    const runner = makeRunner();
    let events: AgentEvent[] = [];
    try {
      events = await turn(runner, { prompt: 'x', policy: 'superuser', sessionId: 'S' });
    } finally {
      runner.dispose();
    }
    expect(spawns()).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({ type: 'error', retryable: false });
  });
});
