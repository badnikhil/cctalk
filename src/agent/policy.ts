/**
 * Permission policy presets — named intents mapped to concrete `claude` flags.
 *
 * `AgentRequest.policy` is a *string* (see `AgentRunner.ts`) precisely because
 * each runner enforces the intent with a different mechanism. This file is the
 * CLI runner's translation table: preset name -> the exact argv it produces and
 * the exact environment the guard hook reads.
 *
 * ## The one source of truth
 *
 * `READONLY_TOOLS` is the single list of tools a read-only run may use. It feeds
 * *four* independent layers, all derived from this one constant:
 *
 *   1. `--tools`           — the tool set the process is even given. Everything
 *                            else (Task, Skill, WebSearch, Cron*, SendMessage,
 *                            EnterWorktree, ...) never exists for that run.
 *   2. `--allowedTools`    — what `--permission-mode dontAsk` may run.
 *   3. `--disallowedTools` — an explicit, named denial of the dangerous five.
 *   4. `hooks/guard.mjs`   — a `PreToolUse` hook that re-derives the same list
 *                            from `CCTALK_ALLOWED_TOOLS` (see `GUARD_ENV`) and
 *                            additionally enforces path containment.
 *
 * Layers 1-3 are the CLI's own machinery and could in principle be weakened by
 * a future CLI change or a stray settings file. Layer 4 is ours, runs in our
 * process, and fails closed. Non-owner contacts reach this code path, so the
 * enforcement has to be real rather than advisory — hence the redundancy.
 *
 * ## Adding a policy
 *
 * Add an entry to `POLICY_PRESETS`. That is a data change: `policyFlags()`,
 * `policyEnv()` and every caller keep working unchanged. `full` (added
 * 2026-07-27, ADR-035) is the worked example: it widens the tool lists and sets
 * `enforcePaths: false`; nothing else in the runner needed to change.
 *
 * ## What `full` does NOT change
 *
 * The deny globs. `.env`, `*.key`, `*.pem`, `id_rsa*`, `credentials*` and the
 * credential directories in `ALWAYS_DENIED_GLOBS` are denied under every preset,
 * and the guard hook is installed on every run whatever the policy. What `full`
 * gives up is *path containment* — and, because it grants `Bash`, containment
 * stops being enforceable at all rather than merely being switched off. See the
 * comment on `PolicyPreset.enforcePaths` and the honest limits section at the
 * top of `hooks/guard.mjs`.
 */

/** Valid values of the CLI's `--permission-mode` flag (verified against 2.1.220). */
export type PermissionMode =
  | 'acceptEdits'
  | 'auto'
  | 'bypassPermissions'
  | 'manual'
  | 'dontAsk'
  | 'plan';

/**
 * THE read-only tool list. `hooks/guard.mjs` receives exactly this list through
 * `CCTALK_ALLOWED_TOOLS` and denies anything absent from it, so there is no
 * second copy anywhere to drift out of sync.
 */
export const READONLY_TOOLS: readonly string[] = Object.freeze([
  'Read',
  'Glob',
  'Grep',
  'NotebookRead',
  'TodoWrite',
]);

/**
 * Tools named explicitly on `--disallowedTools`. Redundant with `--tools` (which
 * already omits them) but stated out loud: a named denial survives a future CLI
 * change to how `--tools` is interpreted, and it documents intent at the call
 * site of anyone reading `ps`.
 */
export const READONLY_DENIED_TOOLS: readonly string[] = Object.freeze([
  'Write',
  'Edit',
  'NotebookEdit',
  'Bash',
  'WebFetch',
]);

/**
 * THE `full` tool list — ordinary Claude Code, minus the tools that would let a
 * run escape the bridge's framing.
 *
 * Everything `readonly` has, plus the four that make it an actual assistant
 * (`Bash`, `Write`, `Edit`, `NotebookEdit`) and the two that give it the
 * internet (`WebSearch`, `WebFetch`) — the owner's concrete complaint was that
 * the bridge "cant even access internet".
 *
 * Deliberately absent, and they must stay absent: `Task` (spawns subagents that
 * do not inherit this argv), `Skill`, `CronCreate`/`CronDelete` (schedules work
 * outside any of this), `SendMessage` (messages people as the user) and the
 * worktree tools. ADR-014 measured all of them being offered to a chat-driven
 * run when `--tools` was omitted.
 */
export const FULL_TOOLS: readonly string[] = Object.freeze([
  ...READONLY_TOOLS,
  'Bash',
  'Write',
  'Edit',
  'NotebookEdit',
  'WebSearch',
  'WebFetch',
]);

/**
 * `--disallowedTools` under `full`. `--tools` already omits every one of these,
 * so this is the same belt-and-braces named denial `READONLY_DENIED_TOOLS` is:
 * it survives a future CLI change to how `--tools` is interpreted, and a deny
 * rule beats an allow rule in the CLI's own precedence.
 */
export const FULL_DENIED_TOOLS: readonly string[] = Object.freeze([
  'Task',
  'Skill',
  'CronCreate',
  'CronDelete',
  'SendMessage',
  'EnterWorktree',
]);

/**
 * Directories that are denied for every contact and every policy, regardless of
 * `roots`. These hold credentials, agent state and dotfile config; nothing in a
 * "what did I change yesterday?" question needs them.
 *
 * `hooks/guard.mjs` hardcodes the same set as a floor — it must deny these even
 * if the environment it is handed is empty or hostile. That duplication is
 * deliberate and can only ever make the guard *stricter*, never looser.
 */
export const ALWAYS_DENIED_GLOBS: readonly string[] = Object.freeze([
  '~/.claude/**',
  '~/.openclaw/**',
  '~/.ssh/**',
  '~/.aws/**',
  '~/.gnupg/**',
  '~/.config/**',
]);

/** Secret-shaped files denied even inside an allowed root. */
export const DEFAULT_DENY_GLOBS: readonly string[] = Object.freeze([
  '**/.env*',
  '**/*.key',
  '**/*.pem',
  '**/id_rsa*',
  '**/.git/config',
  '**/credentials*',
]);

/** Environment variables the runner sets and `hooks/guard.mjs` reads. */
export const GUARD_ENV = Object.freeze({
  /** `path.delimiter`-separated absolute directories the run may read. */
  roots: 'CCTALK_ROOTS',
  /** `path.delimiter`-separated deny globs, on top of the guard's own floor. */
  denyGlobs: 'CCTALK_DENY_GLOBS',
  /** Space-separated tool names the run may use. Missing => deny everything. */
  allowedTools: 'CCTALK_ALLOWED_TOOLS',
  /** Policy preset name, for the denial log line only. */
  policy: 'CCTALK_POLICY',
  /**
   * `'0'` disables the guard's path-containment check; anything else (including
   * absent) enforces it. Absence therefore means the *stricter* behaviour, which
   * is the only safe default for a variable an attacker might manage to unset.
   * Deny globs are unaffected by this and apply in every mode.
   */
  enforcePaths: 'CCTALK_ENFORCE_PATHS',
  /** Opaque id echoed into denial log lines so the daemon can correlate. */
  runId: 'CCTALK_RUN_ID',
  /** Set to '1' to also log allow decisions. Never affects the decision. */
  verbose: 'CCTALK_GUARD_VERBOSE',
  /**
   * Optional JSONL file the guard appends decisions to. Needed because the CLI
   * does not forward a hook's stderr to its own stderr, so stderr alone is not
   * a channel the daemon can read back.
   */
  logFile: 'CCTALK_GUARD_LOG',
} as const);

export interface PolicyPreset {
  /** Preset name, matching `AgentRequest.policy` / `defaults.policy` in config. */
  readonly name: string;
  /** One line, for logs and error messages. */
  readonly description: string;
  readonly permissionMode: PermissionMode;
  /**
   * Tools the process is given at all (`--tools`). Names the CLI does not know
   * are ignored silently, so listing an optional tool is safe.
   */
  readonly tools: readonly string[];
  /** `--allowedTools`: what `dontAsk` may actually run. */
  readonly allowedTools: readonly string[];
  /** `--disallowedTools`: named, explicit denials. */
  readonly disallowedTools: readonly string[];
  /**
   * When true the guard hook additionally confines every file path to
   * `AgentRequest.roots`.
   *
   * **Deny globs are not covered by this flag.** They apply under every preset,
   * enforcing or not — that is the point of ADR-035's second half.
   *
   * Setting it false is not "containment off, everything else the same". A
   * preset that turns it off is also a preset that grants `Bash`, and once a
   * shell is available a path check has nothing left to check: `cat`, a
   * redirect, `base64`, `python -c` or any other interpreter reaches a file
   * without ever putting its path in a field the guard inspects.
   */
  readonly enforcePaths: boolean;
}

export const POLICY_PRESETS: Readonly<Record<string, PolicyPreset>> = Object.freeze({
  readonly: Object.freeze({
    name: 'readonly',
    description:
      'Read and search inside the contact’s roots. No writes, no shell, no network fetches.',
    permissionMode: 'dontAsk',
    tools: READONLY_TOOLS,
    allowedTools: READONLY_TOOLS,
    disallowedTools: READONLY_DENIED_TOOLS,
    enforcePaths: true,
  }),

  /**
   * `full` — ordinary Claude Code, for the owner only (ADR-035).
   *
   * ## The permission mode, and why it is `dontAsk` rather than `bypassPermissions`
   *
   * The requirement is "never blocks on a prompt when there is no TTY". Both
   * qualify; they differ in what is left standing afterwards, and that is the
   * whole reason for the choice.
   *
   * - `bypassPermissions` approves everything the CLI knows about. It makes
   *   `--allowedTools` a no-op, so layer 2 of ADR-014's four simply stops
   *   existing, and the documentation is explicit that it is for isolated
   *   containers — this daemon runs on the owner's actual laptop.
   * - `dontAsk` runs *only* pre-approved tools and **denies** anything else
   *   instead of prompting for it. Handing it the same explicit list as
   *   `--tools` therefore keeps the run unattended **and** fail-closed: a tool
   *   that appears in a future CLI release, or one this file forgets to list,
   *   is denied rather than auto-approved.
   *
   * Both were measured live against 2.1.220 with this exact argv. Under
   * `dontAsk` with the list below, `Bash` and `Write` both executed with no
   * prompt and no TTY; under `bypassPermissions` the guard's deny still held,
   * which is what made it safe to pick on the merits rather than out of need.
   *
   * ## `enforcePaths: false`
   *
   * Not a relaxation the guard can compensate for — see the note on the field.
   * Deny globs remain, and remain structural for `Read`/`Write`/`Edit`.
   */
  full: Object.freeze({
    name: 'full',
    description:
      'Ordinary Claude Code: shell, edits, and the internet. Secrets are still blocked; paths are not confined.',
    permissionMode: 'dontAsk',
    tools: FULL_TOOLS,
    allowedTools: FULL_TOOLS,
    disallowedTools: FULL_DENIED_TOOLS,
    enforcePaths: false,
  }),
});

export class PolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PolicyError';
  }
}

/** Registered preset names, sorted. */
export function policyNames(): string[] {
  return Object.keys(POLICY_PRESETS).sort();
}

/**
 * Look up a preset. Throws rather than falling back to a default: an unknown
 * policy name means the config and the code disagree about what is permitted,
 * and guessing in that situation is how a read-write run happens by accident.
 */
export function getPolicy(name: string): PolicyPreset {
  const preset = POLICY_PRESETS[name];
  if (!preset) {
    throw new PolicyError(
      `unknown permission policy "${name}" (known: ${policyNames().join(', ')})`,
    );
  }
  return preset;
}

/**
 * `--allowedTools` / `--disallowedTools` / `--tools` all take a single
 * "comma or space-separated list" argument. Space-separated inside one argv
 * entry keeps it to one token, which matters because these options are
 * *variadic* in the CLI's parser and would otherwise swallow later arguments.
 */
export function toolListArg(tools: readonly string[]): string {
  return tools.join(' ');
}

/**
 * The concrete flags for a preset, in a fixed order.
 *
 * Callers must not append a bare positional argument after these: `--tools`,
 * `--allowedTools` and `--disallowedTools` are variadic, so a trailing
 * positional would be consumed as another tool name. The runners pass the
 * prompt on stdin, which sidesteps the problem entirely.
 */
export function policyFlags(policy: PolicyPreset): string[] {
  const flags = ['--permission-mode', policy.permissionMode];
  if (policy.tools.length > 0) flags.push('--tools', toolListArg(policy.tools));
  if (policy.allowedTools.length > 0) {
    flags.push('--allowedTools', toolListArg(policy.allowedTools));
  }
  if (policy.disallowedTools.length > 0) {
    flags.push('--disallowedTools', toolListArg(policy.disallowedTools));
  }
  return flags;
}

export interface GuardEnvInput {
  policy: PolicyPreset;
  /** Absolute directories the run may read. */
  roots: readonly string[];
  /** Contact/config deny globs, merged with `ALWAYS_DENIED_GLOBS`. */
  denyGlobs?: readonly string[];
  /** Correlation id for denial log lines. */
  runId?: string;
  verbose?: boolean;
  /** Optional JSONL audit file the guard appends every logged decision to. */
  logFile?: string;
}

/**
 * The environment `hooks/guard.mjs` reads. Kept next to `policyFlags` so the
 * argv and the guard can never be configured from different sources.
 *
 * `pathDelimiter` is injectable purely so tests can pin it; production always
 * uses `path.delimiter`.
 */
export function policyEnv(
  input: GuardEnvInput,
  pathDelimiter: string = ':',
): Record<string, string> {
  const globs = [...ALWAYS_DENIED_GLOBS, ...(input.denyGlobs ?? DEFAULT_DENY_GLOBS)];
  const seen = new Set<string>();
  const merged = globs.filter((g) => (seen.has(g) ? false : (seen.add(g), true)));

  const env: Record<string, string> = {
    [GUARD_ENV.policy]: input.policy.name,
    [GUARD_ENV.allowedTools]: toolListArg(input.policy.allowedTools),
    [GUARD_ENV.roots]: input.roots.join(pathDelimiter),
    [GUARD_ENV.denyGlobs]: merged.join(pathDelimiter),
    // Always written, never omitted: the guard treats *absent* as "enforce", so
    // stating it explicitly makes the two ends agree instead of relying on a
    // default, while an unset variable still fails the safe way.
    [GUARD_ENV.enforcePaths]: input.policy.enforcePaths ? '1' : '0',
  };
  if (input.runId) env[GUARD_ENV.runId] = input.runId;
  if (input.verbose) env[GUARD_ENV.verbose] = '1';
  if (input.logFile) env[GUARD_ENV.logFile] = input.logFile;
  return env;
}
