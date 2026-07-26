# `src/agent/claude-cli/` — the Claude Code execution layer

Built 2026-07-26. Implements `AgentRunner` (`../AgentRunner.ts`) by spawning the
real `claude` binary (ADR-005), with permissions enforced by `hooks/guard.mjs`
(ADR-014). Two presets: `readonly` (the default and the floor) and `full`
(ADR-035, owner-only). The guard is installed on **every** run whatever the
policy, and its deny globs — `.env`, keys, credentials, `~/.ssh` — apply under
both. Path containment does not apply under `full`; read the header of
`hooks/guard.mjs` for the honest limits before assuming anything else does.

## Files

| File | What it is |
| --- | --- |
| `index.ts` | The two `AgentRunnerRegistration`s. Registered in `../registry.ts`. |
| `args.ts` | argv, child environment, inline `--settings` that installs the guard, guard discovery. |
| `parse.ts` | NDJSON -> `AgentEvent`. Pure functions, no I/O. |
| `stream.ts` | `AsyncQueue`, `TerminalGate`, `killChild`, `TailBuffer`. |
| `oneShot.ts` | `OneShotCliRunner` — a process per turn. Also the fallback path. |
| `persistent.ts` | `PersistentCliRunner` — a process per conversation. The default. |

Policy presets live in `../policy.ts`, the system-prompt builder in
`../prompt.ts`, and the guard itself in `hooks/guard.mjs` at the repo root
(outside `src/` because it must keep working when the build is broken).

## Registered runners

| Name | Class | Notes |
| --- | --- | --- |
| `claude-cli` | `PersistentCliRunner` | Default. One process per conversation via `--input-format stream-json`; falls back to one-shot on any process failure. |
| `claude-cli-oneshot` | `OneShotCliRunner` | A process per turn. Switch to it with one config value if the persistent path is ever suspected. |

## Four enforcement layers, one source of truth

`READONLY_TOOLS` in `../policy.ts` feeds all of these:

1. `--tools` — the tool set the process is given at all.
2. `--allowedTools` — what `--permission-mode dontAsk` may run.
3. `--disallowedTools` — explicit named denials.
4. `hooks/guard.mjs` — a `PreToolUse` hook that re-derives the list from
   `CCTALK_ALLOWED_TOOLS` and additionally confines every path to
   `AgentRequest.roots`.

Layer 4 is the one that actually holds, and it is proven to hold on its own: the
live adversarial run opens layers 1-3 completely (Write and Bash both offered
*and* allowed, the outside directory handed over with `--add-dir`) and the guard
still denies. See `agent-docs/04-worklog.md`.

Plus, on every invocation: `--strict-mcp-config` (no MCP servers — without it
the user's own `github` server is attached to a run driven by a chat message),
`--disable-slash-commands`, and `--setting-sources ""`.

## Things that will bite you

- **Never pass `--bare`.** It is the documented recommendation for scripted
  calls and it *skips hooks*. Hooks are the enforcement layer.
- **The prompt goes on stdin, never as a positional argument.** `--tools`,
  `--allowedTools`, `--disallowedTools` and `--add-dir` are variadic and would
  swallow it.
- **`--session-id` creates, `--resume` continues.** Reusing a `--session-id`
  fails with `Session ID <uuid> is already in use`. Never `--fork-session`
  (mints a new id), never `-c/--continue` (directory-scoped).
- **In `hooks/guard.mjs`, use `fs.realpathSync.native`, not `fs.realpathSync`.**
  The JS variant collapses `..` lexically before following symlinks and is not
  kernel-faithful; building the guard on it leaves an exploitable escape. See
  ADR-015.
- **A killed run still emits a `result`** carrying `[ede_diagnostic] ...`. Both
  runners override it with the real reason (timed out / cancelled).
