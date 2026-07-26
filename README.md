# cctalk

Talk to your codebase from WhatsApp. A self-hosted daemon that routes chat messages to the [Claude Code](https://claude.com/claude-code) CLI and sends the answer back.

```
you (WhatsApp)  ──▶  cctalk  ──▶  claude -p  ──▶  your projects (read-only)
      ▲                                                   │
      └───────────────── answer, chunked & paced ─────────┘
```

Ask `what does the router in apidash do?` from your phone and get a real answer, because a real Claude Code session read the real files.

## Why it exists

Existing bridges either wrap an API key (so they lose Claude Code's tooling) or run as third-party integrations (so they bill against extra usage rather than your plan). cctalk spawns the actual `claude` binary you already have logged in, which keeps both the tools and the entitlement.

The rest of the design is about the uncomfortable part: a chat message is an untrusted input that reaches a shell. Most of this repo is the machinery that makes that safe enough to run on a personal number.

## Features

- **Pluggable channels.** WhatsApp ships; a `Channel` is one directory, one registry line, one config block. A console channel exists so the whole pipeline is testable without WhatsApp.
- **Default-deny allowlist.** Unknown senders get *nothing* — no reply, no error, no signal that anything is there.
- **Per-role permissions.** `readonly` (read/search inside configured roots) or `full` (ordinary Claude Code: shell, edits, web). Roles map to policies declaratively.
- **A real permission guard.** A `PreToolUse` hook, not just CLI flags — it runs regardless of permission mode and is the layer that actually holds.
- **Secrets stay unreadable.** `.env`, `*.key`, `*.pem`, `id_rsa*`, `~/.ssh`, `~/.aws` are denied under *every* policy.
- **Session continuity.** One conversation per chat, or one shared session across all your chats with per-turn speaker labels.
- **`@claude` anywhere.** Address the bridge from any chat or group; owner-only, trigger stripped before the model sees it.
- **Doesn't behave like a bot.** Randomised reply and inter-chunk delays, typing indicators, quiet hours, rate limits — and it is structurally incapable of messaging anyone who hasn't messaged it first.

## Requirements

- Node.js ≥ 20
- The `claude` CLI, logged in (`claude auth status` should show `loggedIn: true`)
- A WhatsApp account to link as a companion device

## Setup

```bash
npm install
cp config/cctalk.config.example.jsonc config/cctalk.config.jsonc
npx tsx src/index.ts --check     # validate config before connecting
npm run login                    # scan the QR from WhatsApp → Linked Devices
npm run dev                      # start the daemon
```

`npm run login` prints the exact contact id to paste into your allowlist. Use it verbatim — the match is literal.

Try it without WhatsApp:

```bash
npm run dev:console -- --as whatsapp:919XXXXXXXXX
```

## Commands

| | |
|---|---|
| `/help` | generated from the registry, so it can't drift |
| `/new` | reset the session |
| `/projects`, `/reindex` | what it can see; rebuild the index |
| `/allow <number> [role]`, `/deny`, `/who` | manage access, no restart |
| `/status`, `/stop`, `/whoami` | in-flight runs; cancel; who am I |

## Architecture

Ports and adapters. Core depends only on interfaces.

```
Channel (adapter) ──▶ InboundMessage ──▶ pipeline ──▶ AgentRunner (adapter)
      ▲                                      │
      └────────────── OutboundMessage ◀───────┘
```

The pipeline is a middleware chain — `dedupe → allowlist → mention → ratelimit → quietHours → commands → index → agent` — declared as an array. Adding a feature is a new middleware file and one line, never an edit to a growing function. Delivery happens in exactly one place, so no stage can skip rendering, chunking, pacing or audit.

| Port | Interface | Implementations |
|---|---|---|
| Channel | `src/channels/Channel.ts` | `whatsapp`, `console` |
| Agent runner | `src/agent/AgentRunner.ts` | persistent + one-shot `claude` CLI |
| Store | `src/store/Store.ts` | JSON file (atomic writes) |

## Security model

Three independent layers, because a chat message reaches a shell:

1. **Flags** — `--allowedTools` / `--disallowedTools` / `--permission-mode`, plus `--strict-mcp-config`, `--disable-slash-commands` and `--setting-sources ""` so your personal Claude Code config and MCP servers never attach to a chat-driven run.
2. **`hooks/guard.mjs`** — a `PreToolUse` hook. Fires regardless of permission mode. Denies unlisted tools, paths outside the contact's roots (resolved with `realpathSync.native`, so symlink and `..` escapes are caught), and the secret globs. Fails closed on any malformed input.
3. **Scoping** — `cwd` and `--add-dir` set per contact.

**Honest limits.** Under the `full` policy a shell is available, so path confinement is no longer enforceable — `roots` becomes a starting point, not a boundary. Secret-blocking stays structural for `Read`/`Write`/`Edit` and is best-effort for `Bash`. Prompt text is guidance, never enforcement.

Everything is audited to `~/.cctalk/audit.jsonl`; every guard denial to `~/.cctalk/guard.jsonl`.

## ⚠️ Read before linking a number

This uses [Baileys](https://github.com/WhiskeySockets/Baileys), an unofficial reverse-engineered WhatsApp client. **This violates WhatsApp's Terms of Service and your number can be banned.**

The official WhatsApp Cloud API cannot do what this does — it issues a separate Meta-owned number with its own inbox and cannot access your existing chats. There is no sanctioned path to automating a personal WhatsApp account. If you don't specifically need *your* number and *your* chats, use Telegram's Bot API instead; it's official, free, and has no personal-use restriction.

If you proceed:

- Don't link a number you rely on for 2FA or anything critical.
- The auth directory **is** your logged-in session. Anyone who copies it is you, with no second factor. It's gitignored and `chmod 700` — keep it that way.
- Never install third-party "anti-ban" packages. A popular one was caught exfiltrating exactly these credentials.
- This bridge only ever replies to people who message it. Keep it that way; cold outbound is the most-cited ban trigger.

Risk is not zero even so. Reply-only, low-volume, allowlisted use is the mildest profile this approach has, not a safe one.

## Development

```bash
npm run typecheck
npm test          # vitest
npm run build
```

## License

MIT
