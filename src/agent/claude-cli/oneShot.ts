import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';

import type { AgentEvent, AgentRequest, AgentRunner } from '../AgentRunner.js';
import { getPolicy } from '../policy.js';
import type { Logger } from '../../util/logger.js';
import { buildArgs, buildEnv, resolveGuardPath, type CliInvocation } from './args.js';
import { NdjsonSplitter, eventsFromCliMessage, parseCliLine } from './parse.js';
import { AsyncQueue, TailBuffer, TerminalGate, killChild } from './stream.js';

/**
 * `OneShotCliRunner` — one `claude` process per turn.
 *
 * The simple, obviously-correct implementation: spawn, write the prompt to
 * stdin, read NDJSON until the `result` line, exit. Nothing survives the turn,
 * so nothing can leak between turns and a wedged process cannot outlive the
 * question that created it.
 *
 * It is also `PersistentCliRunner`'s fallback, which is why it lives in its own
 * file and takes its whole configuration as arguments: when the long-lived
 * child dies mid-turn, the persistent runner replays the same turn through this
 * class with `--resume`, and the contact never learns anything went wrong.
 *
 * Continuity across turns is `--resume <id>`, never a second `--session-id`:
 * `--session-id` *creates*, and reusing one fails outright with
 * "Session ID <uuid> is already in use".
 */

export interface CliRunnerOptions {
  /** Registry name this instance answers to. */
  name?: string;
  /** Path to the `claude` binary (`agent.binary`). */
  binary: string;
  /** `agent.model`. */
  model: string;
  /** `agent.timeoutMs` — hard wall-clock cap, always applied. */
  timeoutMs: number;
  logger: Logger;
  /** Overrides guard discovery. Mostly for tests. */
  guardPath?: string;
  /** JSONL file the guard appends its decisions to. */
  guardLogFile?: string;
  /** Log allow decisions too (noisy; debugging only). */
  guardVerbose?: boolean;
}

export const ONE_SHOT_RUNNER_NAME = 'claude-cli-oneshot';

export class OneShotCliRunner implements AgentRunner {
  readonly name: string;
  readonly #opts: CliRunnerOptions;
  readonly #guardPath: string;
  readonly #log: Logger;

  constructor(opts: CliRunnerOptions) {
    this.name = opts.name ?? ONE_SHOT_RUNNER_NAME;
    this.#opts = opts;
    // Resolved once, at construction. A missing guard must fail here — loudly,
    // at startup — rather than produce an unguarded run at message time.
    this.#guardPath = opts.guardPath ?? resolveGuardPath();
    this.#log = opts.logger.child({ mod: 'claude-cli', runner: this.name });
  }

  run(req: AgentRequest, signal: AbortSignal): AsyncIterable<AgentEvent> {
    return runOneShot(req, signal, {
      ...this.#opts,
      guardPath: this.#guardPath,
      logger: this.#log,
    });
  }
}

interface OneShotContext extends CliRunnerOptions {
  guardPath: string;
  logger: Logger;
  /** Extra note emitted as `progress` before the run starts (fallback path). */
  preamble?: string;
}

/**
 * The whole turn: spawn, stream, terminate. Exposed as a function so
 * `PersistentCliRunner` can reuse it verbatim as its fallback.
 */
export function runOneShot(
  req: AgentRequest,
  signal: AbortSignal,
  ctx: OneShotContext,
): AsyncIterable<AgentEvent> {
  const queue = new AsyncQueue<AgentEvent>();
  const gate = new TerminalGate();
  const log = ctx.logger;

  let timedOut = false;
  let aborted = false;

  /**
   * Killing the CLI does not produce a silent exit: on SIGTERM it emits a final
   * `result` of `error_during_execution` carrying an internal diagnostic string
   * (`[ede_diagnostic] result_type=user ...`). That line reaches us before the
   * process closes and would otherwise become the answer a contact reads on
   * their phone. When *we* stopped the run, our reason is the true one and wins.
   */
  const emit = (raw: AgentEvent): void => {
    let event = raw;
    if (event.type === 'error') {
      if (aborted) {
        event = { type: 'error', message: 'the run was cancelled', retryable: false };
      } else if (timedOut) {
        event = {
          type: 'error',
          message: `the run took longer than ${Math.round(ctx.timeoutMs / 1000)}s and was stopped`,
          retryable: true,
        };
      }
    }
    const admitted = gate.admit(event);
    if (admitted !== undefined) queue.push(admitted);
  };

  const finish = (): void => queue.close();

  let policy;
  try {
    policy = getPolicy(req.policy);
  } catch (err) {
    emit({
      type: 'error',
      message: err instanceof Error ? err.message : String(err),
      // A bad policy name is a config bug; retrying changes nothing.
      retryable: false,
    });
    finish();
    return queue;
  }

  const runId = randomUUID();
  const invocation: CliInvocation = {
    binary: ctx.binary,
    model: ctx.model,
    policy,
    cwd: req.cwd,
    roots: req.roots,
    guardPath: ctx.guardPath,
    runId,
    ...(req.sessionId === undefined
      ? { newSessionId: randomUUID() }
      : { resumeSessionId: req.sessionId }),
    ...(req.systemPromptAppend === undefined
      ? {}
      : { systemPromptAppend: req.systemPromptAppend }),
    ...(req.maxTurns === undefined ? {} : { maxTurns: req.maxTurns }),
    ...(req.maxBudgetUsd === undefined ? {} : { maxBudgetUsd: req.maxBudgetUsd }),
    ...(ctx.guardLogFile === undefined ? {} : { guardLogFile: ctx.guardLogFile }),
    ...(ctx.guardVerbose === undefined ? {} : { guardVerbose: ctx.guardVerbose }),
  };

  if (ctx.preamble !== undefined) emit({ type: 'progress', note: ctx.preamble });

  // A *resumed* id already exists, so core can be told about it immediately —
  // that is what stops a failed run from orphaning the session.
  //
  // A *minted* id is deliberately NOT announced here. It only becomes a real
  // session once the CLI accepts it, which it reports in `system/init`
  // (parse.ts turns that into the `session` event). Announcing it earlier would
  // have core persist an id that never existed if the spawn failed, and every
  // later turn would then fail with "no conversation found to resume".
  if (invocation.resumeSessionId !== undefined) {
    emit({ type: 'session', sessionId: invocation.resumeSessionId });
  }

  let child: ChildProcess;
  try {
    child = spawn(invocation.binary, buildArgs(invocation), {
      cwd: req.cwd,
      env: buildEnv(invocation),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    emit({
      type: 'error',
      message: `could not start ${invocation.binary}: ${err instanceof Error ? err.message : String(err)}`,
      retryable: false,
    });
    finish();
    return queue;
  }

  const splitter = new NdjsonSplitter();
  const stderr = new TailBuffer();
  let sawResult = false;

  const timer = setTimeout(() => {
    timedOut = true;
    log.warn({ runId, timeoutMs: ctx.timeoutMs }, 'agent run timed out; killing child');
    killChild(child);
  }, ctx.timeoutMs);
  timer.unref();

  const onAbort = (): void => {
    aborted = true;
    killChild(child);
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });

  const cleanup = (): void => {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  };

  const consume = (line: string): void => {
    const parsed = parseCliLine(line);
    if (parsed === undefined) {
      // Garbage between JSON lines is normal enough (warnings, ANSI) that it
      // must not be fatal, but it is worth seeing at debug level.
      log.debug({ runId, line: line.slice(0, 200) }, 'unparseable line from claude');
      return;
    }
    if (parsed['type'] === 'result') sawResult = true;
    for (const event of eventsFromCliMessage(parsed)) emit(event);
  };

  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    for (const line of splitter.push(chunk)) consume(line);
  });

  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => stderr.push(chunk));

  child.on('error', (err) => {
    cleanup();
    emit({
      type: 'error',
      message: `could not start ${invocation.binary}: ${err.message}`,
      retryable: false,
    });
    finish();
  });

  child.on('close', (code, signalName) => {
    cleanup();
    for (const line of splitter.flush()) consume(line);

    if (splitter.droppedLines > 0) {
      log.warn({ runId, dropped: splitter.droppedLines }, 'dropped oversized NDJSON line(s)');
    }

    if (!gate.terminated) {
      if (aborted) {
        emit({ type: 'error', message: 'the run was cancelled', retryable: false });
      } else if (timedOut) {
        emit({
          type: 'error',
          message: `the run took longer than ${Math.round(ctx.timeoutMs / 1000)}s and was stopped`,
          retryable: true,
        });
      } else {
        const tail = stderr.tail();
        emit({
          type: 'error',
          message:
            `claude exited ${signalName ? `on ${signalName}` : `with code ${code ?? 'unknown'}`}` +
            `${sawResult ? '' : ' before producing a result'}${tail ? `: ${tail}` : ''}`,
          retryable: true,
        });
      }
    }
    finish();
  });

  // The prompt goes on stdin — see the argv rules in args.ts.
  child.stdin?.on('error', () => {
    // EPIPE when the child died first; `close` reports the real failure.
  });
  child.stdin?.end(req.prompt);

  return iterate(queue, () => killChild(child));
}

/**
 * Wrap the queue so that a consumer abandoning the iterator (a `break`, or an
 * exception upstream) kills the child instead of leaking a `claude` process.
 */
async function* iterate(
  queue: AsyncQueue<AgentEvent>,
  onLeave: () => void,
): AsyncIterable<AgentEvent> {
  try {
    for await (const event of queue) yield event;
  } finally {
    onLeave();
  }
}
