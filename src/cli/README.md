# `src/cli/` — owned by the **core pipeline agent** (with the channel agents)

`package.json` points at these paths:

| script | file | status / owner |
| --- | --- | --- |
| `npm run login` | `src/cli/login.ts` | **built** (WhatsApp channel agent) — QR pairing, `--pairing-code <phone>`, `--config`, `--timeout`, `--help` |
| `npm run dev:console` | `src/cli/console.ts` | **built** (core pipeline agent) — the whole bridge on stdin/stdout, no chat app attached |
| `npm run dev` | `src/index.ts` | **built** (core pipeline agent) — the daemon entry point |

All three work today, as do `npm run typecheck`, `npm test` and `npm run build`.

## `npm run dev` — the daemon

```
-c, --config <path>   config file (default: $CCTALK_CONFIG, ./config/cctalk.config.jsonc, ...)
    --check           validate config + preflight, print a summary, exit
    --log-level <lvl> trace|debug|info|warn|error|fatal|silent
-h, --help
```

`--check` is the fastest way to find out why it will not start. Startup fails
loudly on a bad config (ADR-008) or a world that does not match it — missing
`claude` binary, missing contact root (ADR-023). SIGINT/SIGTERM shut down
gracefully: stop accepting, finish in-flight replies, close the store. A second
signal exits immediately.

## `npm run dev:console` — the harness

```bash
npm run dev:console -- --as whatsapp:919XXXXXXXXX
npm run dev:console -- --as nobody:12345          # watch default-deny say nothing
npm run dev:console -- --fake-agent --no-delays   # pipeline iteration, no claude call
```

```
--as <contactId>     identity to send as (default: first enabled contact)
--conversation <id>  conversation id (default "console")
--group              pretend it is a group chat
--markdown <flavor>  whatsapp | markdownv2 | html | none (default none)
--no-delays          skip the safety pacing
--fake-agent         built-in echo runner instead of the real one
-c, --config <path>  config file
--log-level <lvl>    default warn
```

It registers the console channel into a **local** registry — `src/channels/index.ts`
is untouched, because a daemon on a real phone number should not listen on
stdin — and disables every other channel for the run, so WhatsApp is never
connected while you are poking at the pipeline.
