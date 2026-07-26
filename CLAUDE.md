# CLAUDE.md — instructions for AI agents working on cctalk

## What this is

`cctalk` is a modular daemon that bridges chat apps to the Claude Code CLI.
A WhatsApp message from an allowlisted contact is routed to `claude -p`, which
reads the user's projects and answers; the reply goes back to the chat.
WhatsApp is the first `Channel`; Telegram/Discord come later. The Claude Code
CLI is the first `AgentRunner`; the Agent SDK is a possible second.

**Permissions are per contact, and `readonly` is the default** (ADR-001,
ADR-035). Two presets exist in `src/agent/policy.ts`:

- `readonly` — read and search inside that contact's `roots`. Nothing else.
- `full` — ordinary Claude Code: `Bash`, `Write`, `Edit`, `NotebookEdit`,
  `WebSearch`, `WebFetch`. Granted to the owner in the real config, via
  `defaults.policyByRole`.

`full` does **not** unblock secrets: `.env`, `*.key`, `*.pem`, `id_rsa*`,
`credentials*` and the credential directories are denied under every policy.
What it does give up is path containment — and because it grants a shell,
containment stops being enforceable rather than merely being switched off. Under
`full`, `roots` is where the agent starts, not where it is confined.

## Read this before you touch anything

1. **Read `agent-docs/` first.** It is the shared knowledge base between agents —
   architecture, every decision and its rationale, and a dated worklog.
   Start with `agent-docs/00-overview.md`.
2. **Update `agent-docs/` as you go**, not at the end. Every change made, every
   decision taken and why, every finding. Append to `agent-docs/04-worklog.md`
   with today's date, and update `01-architecture.md` / `02-decisions.md` when
   your work changes or supersedes what is written there.
3. `agent-docs/` is **local only**. It is gitignored. Never `git add` it.

## Never commit

- `agent-docs/` — local knowledge base
- `config/cctalk.config.jsonc` — the real config; it contains phone numbers
- `.auth/`, `auth_info*/`, `~/.cctalk/` — these ARE the logged-in sessions
  (including `~/.cctalk/allowlist.json`, which holds `/allow`-ed numbers)
- `*.log`, `.env*`, `dist/`, `node_modules/`

Do not run `git add`, `git commit`, or `git push` unless the user explicitly asks.
Leave your work as working-tree changes. Never put a real phone number anywhere
in the repo — use `919XXXXXXXXX`.

## Architecture in brief — ports and adapters

Core depends only on interfaces. Concrete transports and agents plug into
registries.

```
Channel (adapter)  ->  InboundMessage  ->  core pipeline  ->  AgentRunner (adapter)
      ^                                          |
      +------------ OutboundMessage <------------+
```

| Port | File | Implemented by |
| --- | --- | --- |
| `Channel` | `src/channels/Channel.ts` | `src/channels/<name>/` |
| `AgentRunner` | `src/agent/AgentRunner.ts` | `src/agent/<name>/` |
| `Store` | `src/store/Store.ts` | `src/store/jsonFile.ts` |
| config | `src/config/schema.ts` | validated at startup |
| formatting | `src/format/markdown.ts`, `src/format/chunk.ts` | flavour-driven |

**The rule that matters most: adding a channel = one new directory + one registry
line + one config block, and ZERO changes to core.** If your change to a channel
requires editing core, the abstraction is wrong — fix the port, not the caller.

There is no plugin auto-discovery and no dynamic `require`. Registration is
explicit in `src/channels/index.ts` and `src/agent/registry.ts` so that "what is
running?" is answerable by reading one file.

## Directory ownership

| Path | Owner |
| --- | --- |
| `src/types/`, `src/util/`, `src/config/`, `src/store/`, `src/format/`, the ports and registries | foundation (done) |
| `src/channels/whatsapp/` | WhatsApp channel agent |
| `src/agent/claude-cli/` | Claude runner + permission-guard agent |
| `src/core/`, `src/index.ts`, `src/cli/` | core pipeline agent |

Each reserved directory has a `README.md` stating its scope. Do not build in
someone else's directory; if you need something from it, define the port instead.

## Code conventions

- **ESM + NodeNext.** Relative imports MUST carry the `.js` extension
  (`import { x } from './y.js'`) even though the source is `.ts`.
- **TypeScript strict.** No `any` in exported signatures; no non-null `!`.
  Prefer `unknown` plus a narrowing check.
- **Ports are interfaces, adapters are classes.** Constructor-inject
  dependencies (`logger`, `store`) — do not import the singleton logger inside a
  channel or runner.
- **Never log `InboundMessage.raw`.** It can be a huge SDK object; the logger
  redacts it, do not defeat that.
- **`Store.seen()` key spaces are owned.** Core owns the bare `messageId`. A
  channel that needs its own dedupe uses a namespaced key
  (`whatsapp:recv:<jid>:<id>`). Sharing the key space makes core drop 100 % of
  traffic, silently — see ADR-011.
- **The queue lane key IS the session key.** `Router` derives both from
  `sessionKeyFor(scope, channel, conversationId, role)`. Never make the lane
  finer-grained than the session: two `claude` processes on one `session_id`
  corrupt the transcript (ADR-004). The invariant is *one lane per session*, not
  "one lane for the daemon".
- **`session.scope: "global"` is owner-only** (ADR-036, revising ADR-030). One
  session across every chat belonging to a `role: "owner"` contact; everyone
  else gets a per-chat session, their own `claude` child and therefore their own
  configured `roots` and policy back. So an owner's effective `roots` are the
  union of all **owners'** (`ownerRoots()`), and narrowing a non-owner's `roots`
  really does isolate them. `unionRoots()` has exactly one caller left — the
  project indexer — and is not the shared session's root set. Do not confuse the
  two.
- **Permissions are fixed when a `claude` child spawns.** `PersistentCliRunner`
  keys children by `childKeyFor(policy, sessionId)` for that reason: handing a
  `readonly` turn to a child started for a `full` one is privilege escalation
  from a chat message. Never key a child by session id alone.
- **A channel must not be able to message someone who has not messaged it.**
  The WhatsApp channel enforces this structurally (ADR-010); a `send()` to an
  unknown conversation throws. Treat that throw as a routing bug, not a retry.
  The `@claude` trigger does not weaken this: triggering in a chat *is* that
  chat messaging us, so the ordinary inbound path records it (ADR-031).
- **The owner check is `contact.role === 'owner'`, from the resolved contact.**
  Never a JID, never `fromMe`, never a flag a channel set. `mentionTriggered` on
  an `InboundMessage` says how a message got here, not that anyone is allowed to
  do anything (ADR-031).
- **Only two characters may never survive in user text: `⟦` and `⟧`** (U+27E6/
  U+27E7), the speaker-label delimiters. Everything else a person types reaches
  the model verbatim — this is a code assistant, and `arr[0]` must stay `arr[0]`
  (ADR-030 as revised 2026-07-27). If you find yourself sanitising a character
  people actually type, that is the bug.
- **`ownerOnly` may be a predicate over the config, and is read through
  `isOwnerOnly()`.** A command's blast radius depends on configuration, so
  anything keyed by `sessionKey` must check *whose* it is before writing to it
  (ADR-032). A key can serve two people: two owners on the shared session, or
  two allowlisted contacts in one group chat. Ask `ctx.sessionKey ===
  GLOBAL_SESSION_KEY` when you mean "is this shared?", never `session.scope`.
- **The config file always wins over the `/allow` overlay.** `~/.cctalk/
  allowlist.json` may only add ids the file does not mention; `/deny` refuses a
  config-authored contact rather than silently doing nothing (ADR-033).
- **Fail loudly at startup, silently at runtime.** Bad config must stop the
  process with a readable message — including an unknown policy name, which
  `preflight` catches so `getPolicy()` never throws mid-question. An unknown
  sender must produce no reply at all.
- **`hooks/guard.mjs` is the enforcement layer, and its limits are written in
  its header. Read them before adding a comment about what it stops.** Deny
  globs are structural for tools that name a path. For `Bash` the inspection is
  best effort and nothing more — a comment claiming a guarantee it does not have
  is worse than no comment (ADR-035).
- **Errors:** throw typed errors (`ConfigError`, `QueueOverflowError`, ...) with
  a message a human can act on.
- Files stay small and single-purpose; put shared logic in `src/util/` or
  `src/format/`, not in a channel.

## Run / test

```bash
npm install
npm run typecheck     # tsc --noEmit over src incl. tests
npm test              # vitest run
npm run build         # tsc -> dist/ (tests excluded)
npm run dev           # daemon (needs src/index.ts — core agent)
npm run login         # WhatsApp QR pairing — WORKS (add -- --help for options)
npm run dev:console   # console channel harness (needs src/cli/console.ts)
```

`npm run typecheck` and `npm test` must both pass before you hand off. Add tests
next to the code as `*.test.ts`; they are typechecked but excluded from the build.

Config for local runs: `cp config/cctalk.config.example.jsonc config/cctalk.config.jsonc`.
Runtime state lives in `~/.cctalk/` (override with `$CCTALK_HOME`, which tests use
to stay out of the real home directory).
