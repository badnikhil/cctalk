/**
 * The agent port.
 *
 * `claude-cli` (spawning the real `claude` binary) is the first implementation;
 * `@anthropic-ai/claude-agent-sdk` is the intended second one. Core only ever
 * sees this interface, so swapping is a config change.
 *
 * This file is interface-only on purpose — no implementation lives here.
 */

/**
 * Streamed run events. A run emits zero or more of `session`/`progress`/
 * `tool`/`text`, and terminates with exactly one `done` **or** one `error`.
 *
 * `session` is emitted as soon as the session id is known — core must persist it
 * even if the run later fails, or follow-ups silently start a new session.
 */
export type AgentEvent =
  | { type: 'session'; sessionId: string }
  | { type: 'progress'; note: string }
  | { type: 'tool'; name: string; summary?: string }
  | { type: 'text'; text: string }
  | { type: 'done'; text: string; sessionId: string; costUsd?: number; numTurns?: number }
  | { type: 'error'; message: string; retryable: boolean };

export interface AgentRequest {
  prompt: string;
  /** Working directory for the run. Normally the contact's first root. */
  cwd: string;
  /** Every directory the run may read. Anything outside is denied by the guard. */
  roots: string[];
  /** Resume this session; `undefined` starts a new one. */
  sessionId?: string;
  /** Extra system-prompt text (who is asking, channel constraints, read-only reminder). */
  systemPromptAppend?: string;
  /** Permission policy preset name, e.g. 'readonly'. */
  policy: string;
  maxTurns?: number;
  maxBudgetUsd?: number;
}

export interface AgentRunner {
  /** Registry key, matching `agent.runner` in config, e.g. 'claude-cli'. */
  readonly name: string;
  /**
   * Execute one turn. Aborting `signal` must terminate the underlying process
   * and end the iterable promptly (an `error` event, or simply return).
   */
  run(req: AgentRequest, signal: AbortSignal): AsyncIterable<AgentEvent>;

  /**
   * Release any long-lived resources. Optional: a stateless runner has nothing
   * to do, but `PersistentCliRunner` holds a `claude` child process per active
   * conversation and those become orphans if the daemon exits without this.
   *
   * Called once by `app.stop()` after channels are stopped. Must be safe to
   * call twice and must not throw.
   */
  dispose?(): void | Promise<void>;
}
