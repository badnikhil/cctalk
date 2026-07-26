import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';

import type { AgentEvent, AgentRequest, AgentRunner } from '../AgentRunner.js';
import { getPolicy, type PolicyPreset } from '../policy.js';
import type { Logger } from '../../util/logger.js';
import {
  buildArgs,
  buildEnv,
  resolveGuardPath,
  streamInputLine,
  type CliInvocation,
} from './args.js';
import { NdjsonSplitter, eventsFromCliMessage, parseCliLine } from './parse.js';
import { AsyncQueue, TailBuffer, TerminalGate, killChild } from './stream.js';
import { runOneShot, type CliRunnerOptions } from './oneShot.js';

/**
 * `PersistentCliRunner` — one `claude` process per active conversation.
 *
 * `--input-format stream-json` keeps a single process serving many turns: hold
 * stdin open and write one NDJSON line per turn, and each turn produces its own
 * `result` on stdout. That removes the CLI's start-up cost (process boot, MCP
 * probing, system-prompt assembly, transcript replay) from every follow-up
 * message, which on a chat interface is most messages.
 *
 * ## Why this is the default, and what it costs
 *
 * The cost is a long-lived process holding an open session, which introduces
 * three failure modes one-shot does not have. Each is handled explicitly:
 *
 *  - **The child dies between turns** (OOM, crash, someone runs `pkill claude`).
 *    The next turn transparently falls back to a one-shot run with `--resume`,
 *    so the contact's question is answered rather than dropped.
 *  - **The child dies mid-turn.** Same fallback, replaying the same prompt. Any
 *    partial `text` already emitted is superseded by the fallback's `done`.
 *  - **The child is never used again.** An idle timer disposes it.
 *
 * Fallback is only for *process* failures. A `result` that reports an API error
 * (a 402, a turn cap) is a real answer to the turn and is passed straight
 * through — retrying it would just spend the user's money twice.
 *
 * ## Keying
 *
 * Children are keyed by **policy name plus session id** (`childKeyFor`). The
 * session id is available because core persists it (`Store.saveSession`) and
 * passes it back as `AgentRequest.sessionId`. Core's `KeyedQueue` guarantees one
 * in-flight turn per conversation, so a child is never asked to serve two turns
 * at once; if it somehow is, the second turn takes the one-shot path instead of
 * interleaving.
 *
 * **Why the policy is in the key and not only in the fingerprint.** A child's
 * permissions are fixed when it spawns: `--tools`, `--allowedTools`,
 * `--permission-mode` and the guard's whole environment are argv and env, and
 * nothing can re-scope them afterwards. So handing a `readonly` turn to a child
 * that was started for a `full` one would silently execute it with shell,
 * write and network access — a privilege escalation, from a chat message, with
 * no trace. Since ADR-036 that is not hypothetical: one session id can legally
 * be served under two policies (two owners configured differently), and the
 * lookup is the only place that decides which process gets the turn. Putting
 * the policy in the key means the wrong child cannot be *found*, which is a
 * stronger statement than "a mismatch is detected and evicted".
 *
 * The fingerprint stays, and still covers the policy among everything else
 * fixed at spawn time (cwd, roots, model, appended system prompt). Change any
 * of them — a contact's roots are edited, a fresh project index is injected —
 * and the child is replaced rather than silently serving the old configuration.
 * Belt and braces on purpose: the key makes the mistake unreachable, the
 * fingerprint catches everything the key does not carry.
 */

export const PERSISTENT_RUNNER_NAME = 'claude-cli';

/** How long an unused child is kept before it is disposed. */
export const DEFAULT_IDLE_MS = 5 * 60 * 1000;
/** Ceiling on simultaneous long-lived children, independent of concurrency. */
export const DEFAULT_MAX_CHILDREN = 8;

export interface PersistentRunnerOptions extends CliRunnerOptions {
  /**
   * Idle eviction timeout. Falls back to `$CCTALK_AGENT_IDLE_MS`, then to
   * `DEFAULT_IDLE_MS`.
   *
   * This is not a config field yet: `AgentConfigSchema` belongs to the
   * foundation agent and adding a key there was out of scope. When core wants
   * it configurable, add `agent.idleMs` and pass it here — nothing else moves.
   */
  idleMs?: number;
  maxChildren?: number;
}

type TurnEvent = AgentEvent | { type: 'fallback'; reason: string };

/**
 * The map key for one child: its policy and its session id.
 *
 * The separator is NUL, which cannot occur in a preset name or a session id,
 * so no pair of (policy, session) can be confused with another. Exported so a
 * test can assert that property rather than infer it from behaviour.
 */
export function childKeyFor(policyName: string, sessionId: string): string {
  return `${policyName}\u0000${sessionId}`;
}

interface ChildState {
  proc: ChildProcess;
  /** `childKeyFor(policyName, sessionId)` — the map key this child is under. */
  key: string;
  /**
   * The policy this process was spawned with. Its permissions are baked into
   * argv and env, so this can never change for the life of the child.
   */
  policyName: string;
  /** Session id this child is serving. Confirmed from `system/init`. */
  sessionId: string;
  fingerprint: string;
  splitter: NdjsonSplitter;
  stderr: TailBuffer;
  busy: boolean;
  alive: boolean;
  /** Sink for the turn currently in flight. */
  sink: ((event: TurnEvent) => void) | undefined;
  idleTimer: NodeJS.Timeout | undefined;
  lastUsed: number;
}

export class PersistentCliRunner implements AgentRunner {
  readonly name: string;
  readonly #opts: PersistentRunnerOptions;
  readonly #guardPath: string;
  readonly #log: Logger;
  readonly #idleMs: number;
  readonly #maxChildren: number;
  readonly #children = new Map<string, ChildState>();
  #disposed = false;

  constructor(opts: PersistentRunnerOptions) {
    this.name = opts.name ?? PERSISTENT_RUNNER_NAME;
    this.#opts = opts;
    this.#guardPath = opts.guardPath ?? resolveGuardPath();
    this.#log = opts.logger.child({ mod: 'claude-cli', runner: this.name });
    this.#idleMs = opts.idleMs ?? envInt('CCTALK_AGENT_IDLE_MS') ?? DEFAULT_IDLE_MS;
    this.#maxChildren = opts.maxChildren ?? DEFAULT_MAX_CHILDREN;
  }

  /** Number of live children. Test/observability helper. */
  get activeChildren(): number {
    return this.#children.size;
  }

  /** Kill every child. Core should call this on shutdown. */
  dispose(): void {
    this.#disposed = true;
    for (const key of [...this.#children.keys()]) this.#evict(key, 'runner disposed');
  }

  run(req: AgentRequest, signal: AbortSignal): AsyncIterable<AgentEvent> {
    return this.#run(req, signal);
  }

  async *#run(req: AgentRequest, signal: AbortSignal): AsyncGenerator<AgentEvent> {
    const gate = new TerminalGate();
    let fallbackReason: string | undefined;
    let observedSessionId: string | undefined = req.sessionId;

    try {
      for await (const event of this.#persistentTurn(req, signal)) {
        if (event.type === 'fallback') {
          fallbackReason = event.reason;
          break;
        }
        if (event.type === 'session') observedSessionId = event.sessionId;
        const admitted = gate.admit(event);
        if (admitted !== undefined) yield admitted;
      }
    } catch (err) {
      fallbackReason = err instanceof Error ? err.message : String(err);
    }

    if (fallbackReason === undefined && gate.terminated) return;
    if (fallbackReason === undefined) {
      fallbackReason = 'the persistent claude process ended without producing a result';
    }

    this.#log.warn({ reason: fallbackReason }, 'falling back to a one-shot claude run');

    // Resume whatever session we know is real. If the child died before
    // `system/init` and core had no session either, this starts a fresh one
    // rather than resuming an id that may never have been created.
    const fallbackReq: AgentRequest =
      observedSessionId === undefined ? req : { ...req, sessionId: observedSessionId };

    for await (const event of runOneShot(fallbackReq, signal, {
      ...this.#opts,
      guardPath: this.#guardPath,
      logger: this.#log,
    })) {
      const admitted = gate.admit(event);
      if (admitted !== undefined) yield admitted;
    }
  }

  // -------------------------------------------------------------------------

  async *#persistentTurn(req: AgentRequest, signal: AbortSignal): AsyncGenerator<TurnEvent> {
    if (this.#disposed) {
      yield { type: 'fallback', reason: 'the runner is shutting down' };
      return;
    }

    let policy: PolicyPreset;
    try {
      policy = getPolicy(req.policy);
    } catch (err) {
      // Not a fallback: one-shot would fail identically.
      yield {
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
        retryable: false,
      };
      return;
    }

    const fingerprint = fingerprintOf(req, policy, this.#opts.model);
    // Policy is part of the key, so a child spawned under a different policy is
    // not merely rejected here — it is never returned in the first place.
    let child =
      req.sessionId === undefined
        ? undefined
        : this.#children.get(childKeyFor(policy.name, req.sessionId));

    if (child !== undefined && (!child.alive || child.fingerprint !== fingerprint || child.busy)) {
      const why = !child.alive
        ? 'the process had exited'
        : child.busy
          ? 'a turn was already in flight'
          : 'the run configuration changed';
      this.#evict(child.key, why);
      child = undefined;
    }

    if (child === undefined) {
      const spawned = this.#spawn(req, policy, fingerprint);
      if (spawned === undefined) {
        yield { type: 'fallback', reason: 'could not start a persistent claude process' };
        return;
      }
      child = spawned;
    }

    const queue = new AsyncQueue<TurnEvent>();
    let timedOut = false;
    let aborted = false;

    /**
     * When we kill the CLI it still emits a final `result` carrying an internal
     * `[ede_diagnostic] ...` string, which would otherwise become the answer a
     * contact reads. If we stopped the run, our reason is the true one.
     */
    const push = (raw: TurnEvent): void => {
      let event = raw;
      if (event.type === 'error') {
        if (aborted) {
          event = { type: 'error', message: 'the run was cancelled', retryable: false };
        } else if (timedOut) {
          event = {
            type: 'error',
            message: `the run took longer than ${Math.round(this.#opts.timeoutMs / 1000)}s and was stopped`,
            retryable: true,
          };
        }
      }
      queue.push(event);
    };

    child.busy = true;
    child.sink = push;
    if (child.idleTimer !== undefined) clearTimeout(child.idleTimer);
    child.idleTimer = undefined;

    const active = child;
    let settled = false;
    const settle = (): void => {
      if (settled) return;
      settled = true;
      active.sink = undefined;
      active.busy = false;
      active.lastUsed = Date.now();
      if (active.alive) this.#armIdleTimer(active);
      queue.close();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      this.#log.warn({ sessionId: active.sessionId }, 'persistent turn timed out; killing child');
      push({ type: 'error', message: 'timed out', retryable: true });
      this.#evict(active.key, 'turn timed out');
      settle();
    }, this.#opts.timeoutMs);
    timer.unref();

    const onAbort = (): void => {
      aborted = true;
      push({ type: 'error', message: 'cancelled', retryable: false });
      // A cancelled turn leaves the child's transcript in an unknown state, so
      // the child goes rather than being reused for the next question.
      this.#evict(active.key, 'run cancelled');
      settle();
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });

    // Resuming an id that already exists: safe to tell core straight away.
    if (req.sessionId !== undefined) push({ type: 'session', sessionId: req.sessionId });

    try {
      active.proc.stdin?.write(streamInputLine(req.prompt));
    } catch (err) {
      this.#evict(active.key, 'stdin write failed');
      settle();
      yield {
        type: 'fallback',
        reason: `could not write the turn to the persistent process: ${
          err instanceof Error ? err.message : String(err)
        }`,
      };
      return;
    }

    try {
      for await (const event of queue) {
        yield event;
        if (event.type === 'done' || event.type === 'error' || event.type === 'fallback') {
          clearTimeout(timer);
          settle();
        }
      }
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      settle();
    }
  }

  #spawn(req: AgentRequest, policy: PolicyPreset, fingerprint: string): ChildState | undefined {
    this.#enforceChildCap();

    const runId = randomUUID();
    const sessionId = req.sessionId ?? randomUUID();
    const invocation: CliInvocation = {
      binary: this.#opts.binary,
      model: this.#opts.model,
      policy,
      cwd: req.cwd,
      roots: req.roots,
      guardPath: this.#guardPath,
      runId,
      streamInput: true,
      ...(req.sessionId === undefined
        ? { newSessionId: sessionId }
        : { resumeSessionId: req.sessionId }),
      ...(req.systemPromptAppend === undefined
        ? {}
        : { systemPromptAppend: req.systemPromptAppend }),
      ...(req.maxTurns === undefined ? {} : { maxTurns: req.maxTurns }),
      ...(req.maxBudgetUsd === undefined ? {} : { maxBudgetUsd: req.maxBudgetUsd }),
      ...(this.#opts.guardLogFile === undefined
        ? {}
        : { guardLogFile: this.#opts.guardLogFile }),
      ...(this.#opts.guardVerbose === undefined
        ? {}
        : { guardVerbose: this.#opts.guardVerbose }),
    };

    let proc: ChildProcess;
    try {
      proc = spawn(invocation.binary, buildArgs(invocation), {
        cwd: req.cwd,
        env: buildEnv(invocation),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      this.#log.error({ err }, 'spawn of persistent claude process threw');
      return undefined;
    }

    const state: ChildState = {
      proc,
      key: childKeyFor(policy.name, sessionId),
      policyName: policy.name,
      sessionId,
      fingerprint,
      splitter: new NdjsonSplitter(),
      stderr: new TailBuffer(),
      busy: false,
      alive: true,
      sink: undefined,
      idleTimer: undefined,
      lastUsed: Date.now(),
    };
    this.#children.set(state.key, state);

    proc.stdout?.setEncoding('utf8');
    proc.stdout?.on('data', (chunk: string) => {
      for (const line of state.splitter.push(chunk)) this.#consume(state, line);
    });
    proc.stderr?.setEncoding('utf8');
    proc.stderr?.on('data', (chunk: string) => state.stderr.push(chunk));
    proc.stdin?.on('error', () => {
      // Reported through the close handler instead.
    });

    proc.on('error', (err) => {
      this.#log.warn({ err, sessionId: state.sessionId }, 'persistent claude process errored');
      this.#die(state, `claude could not be started: ${err.message}`);
    });

    proc.on('close', (code, signalName) => {
      const tail = state.stderr.tail();
      this.#die(
        state,
        `claude exited ${signalName ? `on ${signalName}` : `with code ${code ?? 'unknown'}`}` +
          `${tail ? `: ${tail}` : ''}`,
      );
    });

    return state;
  }

  #consume(state: ChildState, line: string): void {
    const parsed = parseCliLine(line);
    if (parsed === undefined) {
      this.#log.debug({ line: line.slice(0, 200) }, 'unparseable line from claude');
      return;
    }

    for (const event of eventsFromCliMessage(parsed)) {
      if (event.type === 'session' && event.sessionId !== state.sessionId) {
        // The CLI is authoritative about the id. Re-key so follow-ups find this
        // child; in practice `--session-id`/`--resume` echo back what we sent.
        // The policy half of the key never changes — it is fixed in this
        // process's argv — so only the session half is recomputed.
        this.#children.delete(state.key);
        state.sessionId = event.sessionId;
        state.key = childKeyFor(state.policyName, state.sessionId);
        this.#children.set(state.key, state);
      }
      state.sink?.(event);
    }
  }

  #die(state: ChildState, reason: string): void {
    if (!state.alive) return;
    state.alive = false;
    if (state.idleTimer !== undefined) clearTimeout(state.idleTimer);
    for (const line of state.splitter.flush()) this.#consume(state, line);
    if (this.#children.get(state.key) === state) this.#children.delete(state.key);

    // A death with a turn in flight becomes a fallback, not an error: the
    // contact's question still gets answered, by a fresh one-shot process.
    state.sink?.({ type: 'fallback', reason });
    state.sink = undefined;
  }

  #armIdleTimer(state: ChildState): void {
    if (state.idleTimer !== undefined) clearTimeout(state.idleTimer);
    const timer = setTimeout(() => this.#evict(state.key, 'idle'), this.#idleMs);
    timer.unref();
    state.idleTimer = timer;
  }

  #evict(key: string, why: string): void {
    const state = this.#children.get(key);
    if (state === undefined) return;
    this.#children.delete(key);
    if (state.idleTimer !== undefined) clearTimeout(state.idleTimer);
    state.alive = false;
    this.#log.debug(
      { sessionId: state.sessionId, policy: state.policyName, why },
      'disposing persistent claude process',
    );
    try {
      state.proc.stdin?.end();
    } catch {
      // Falls through to the kill.
    }
    killChild(state.proc);
  }

  /** Drop the least recently used child once the cap is reached. */
  #enforceChildCap(): void {
    while (this.#children.size >= this.#maxChildren) {
      let oldestKey: string | undefined;
      let oldest = Number.POSITIVE_INFINITY;
      for (const [key, state] of this.#children) {
        if (!state.busy && state.lastUsed < oldest) {
          oldest = state.lastUsed;
          oldestKey = key;
        }
      }
      if (oldestKey === undefined) return; // everything is busy; let it grow
      this.#evict(oldestKey, 'child limit reached');
    }
  }
}

/**
 * Everything that is baked into the process at spawn time. A change here means
 * the running child cannot serve the new request — `--append-system-prompt`,
 * `--add-dir` and the guard's environment are all fixed once the process
 * starts, so a changed project index or a changed root list needs a new one.
 */
function fingerprintOf(req: AgentRequest, policy: PolicyPreset, model: string): string {
  const hash = createHash('sha256');
  hash.update(
    JSON.stringify({
      cwd: req.cwd,
      roots: [...req.roots].sort(),
      policy: policy.name,
      model,
      systemPromptAppend: req.systemPromptAppend ?? '',
      maxTurns: req.maxTurns ?? null,
      maxBudgetUsd: req.maxBudgetUsd ?? null,
    }),
  );
  return hash.digest('hex').slice(0, 16);
}

function envInt(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}
