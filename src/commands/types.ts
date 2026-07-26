import type { Channel } from '../channels/Channel.js';
import type { AllowlistAdmin } from '../config/allowlist.js';
import type { Config } from '../config/schema.js';
import type { ResolvedContact } from '../config/resolve.js';
import type { ProjectEntry } from '../projectindex/types.js';
import type { Store } from '../store/Store.js';
import type { InboundMessage } from '../types/message.js';
import type { Logger } from '../util/logger.js';

/**
 * The command contract.
 *
 * **Adding a command is adding one file** under `builtin/` plus one
 * `registry.register(...)` line in `builtin/index.ts`. Nothing else in the
 * codebase changes — in particular `/help` builds itself from the registry, so a
 * new command documents itself the moment it is registered.
 *
 * A command returns the text to send, or `undefined` when it has already used
 * `ctx.reply()` itself (e.g. an interim "working on it…" plus a final answer).
 * The pipeline does the rendering, chunking and paced sending, so a command
 * never touches the channel directly.
 */

export interface AgentInfo {
  runner: string;
  model: string;
  policy: string;
  maxConcurrent: number;
  timeoutMs: number;
}

export interface RunSummary {
  /** `<channel>:<conversationId>` — the session/queue key. */
  key: string;
  channel: string;
  conversationId: string;
  contactId: string;
  startedAt: number;
  sessionId?: string;
}

/**
 * What the running daemon exposes to commands.
 *
 * This is a *port*, declared by the commands module, so a command can never
 * reach into the Router, the indexer or the pipeline directly — which is what
 * keeps "add a command" from turning into "edit core".
 */
export interface CommandHost {
  /** Milliseconds since the daemon started. */
  uptimeMs(): number;
  /** Abort the in-flight agent run for a conversation. False when idle. */
  abortRun(sessionKey: string, reason: string): boolean;
  /** Every agent run currently in flight. */
  activeRuns(): RunSummary[];
  /** Indexed projects visible from `roots`. */
  projects(roots: string[]): Promise<ProjectEntry[]>;
  /** Force a rescan; resolves to the projects visible from `roots` afterwards. */
  reindex(roots: string[]): Promise<ProjectEntry[]>;
  /** Age of the project index, or `undefined` when there is none yet. */
  indexAgeMs(): Promise<number | undefined>;
  agentInfo(): AgentInfo;
  /**
   * The live allowlist: `/allow`, `/deny`, `/who`. Changes take effect on the
   * next message with no restart, because `resolveContact()` reads the same
   * in-memory `config.contacts` this mutates (ADR-033).
   */
  allowlist: AllowlistAdmin;
}

export interface CommandContext {
  /** The command being run (so `/help` can describe itself). */
  command: Command;
  /** Name as typed by the user (may be an alias), lowercased, without the slash. */
  invokedAs: string;
  /** Everything after the command word, trimmed. */
  args: string;
  /** `args` split on whitespace; empty when there are none. */
  argv: string[];

  message: InboundMessage;
  contact: ResolvedContact;
  channel: Channel;
  config: Config;
  store: Store;
  logger: Logger;
  /** `<channel>:<conversationId>` — the key for sessions, queueing and aborts. */
  sessionKey: string;
  registry: CommandRegistry;
  host: CommandHost;
  signal: AbortSignal;

  /** Send a message now (rendered, chunked and paced like any other reply). */
  reply(text: string): Promise<void>;
}

/** Text to send back, or `undefined` when the command already replied. */
export type CommandResult = string | undefined;

/**
 * Who may run a command — `true`/`false`, or a predicate over the config.
 *
 * The predicate form exists because a command's blast radius can depend on
 * configuration. `/new` is the motivating case: under `session.scope:
 * "per-chat"` it resets the caller's own session and is harmless, but under
 * `"global"` there is exactly one session, so any allowlisted contact — the
 * guest included — could wipe the owner's entire history with one word
 * (ADR-032). Encoding that as a predicate keeps the decision next to the
 * command that owns it and keeps enforcement in `dispatchCommand`, rather than
 * scattering `if (scope === 'global')` through the dispatch path and `/help`.
 *
 * It must be a pure function of the config: `/help` calls it to decide what to
 * list, and `dispatchCommand` calls it to decide what to run, and those two
 * must never disagree.
 */
export type OwnerOnly = boolean | ((config: Config) => boolean);

export interface Command {
  /** Canonical name, without the slash. Lowercase. */
  name: string;
  aliases?: string[];
  /** One line, shown by `/help`. Keep it under ~60 characters. */
  description: string;
  /** Optional usage hint, e.g. '/projects [filter]'. */
  usage?: string;
  /**
   * Only `contacts[].role === 'owner'` may run it. May be a predicate over the
   * config — see `OwnerOnly`. Always read it through `isOwnerOnly()`.
   */
  ownerOnly?: OwnerOnly;
  /**
   * The refusal a non-owner sees. Defaults to "/x is owner-only."
   *
   * Worth overriding whenever `ownerOnly` is conditional: "/new is owner-only"
   * is baffling to someone for whom it worked last week under a different
   * `session.scope`. Say what changed, in one line.
   */
  ownerOnlyMessage?: (config: Config) => string;
  /**
   * Bypasses the per-conversation serial queue **and** the rate limiter.
   *
   * Exactly one built-in needs this: `/stop`. A queued `/stop` would sit behind
   * the very run it is meant to cancel and only execute after that run finished,
   * which is the opposite of stopping it.
   */
  immediate?: boolean;
  run(ctx: CommandContext): Promise<CommandResult> | CommandResult;
}

/** Structural type for the registry, declared here to keep imports one-way. */
export interface CommandRegistry {
  register(command: Command): this;
  get(nameOrAlias: string): Command | undefined;
  list(): Command[];
  /** Parse `/name rest`. `undefined` when the text is not a command at all. */
  parse(text: string): { name: string; args: string } | undefined;
  /** The registered command a message would dispatch to, if any. */
  match(text: string): Command | undefined;
  has(name: string): boolean;
}
