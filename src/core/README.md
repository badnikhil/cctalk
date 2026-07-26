# `src/core/` — the message pipeline

Built 2026-07-26. **Read `agent-docs/05-pipeline.md` before changing anything
here** — it is the contract, plus the recipes for adding a middleware or a
command.

## The rule this directory exists to enforce

> Adding a feature is adding a file. It is never editing a god-function.

A middleware is `(ctx, next) => Promise<Outcome>` and may do exactly three
things: pass through (`return next()`), short-circuit with a reply
(`replyWith(STAGE, text)`), or drop silently (`drop(STAGE, reason)`). The order
is an array in `middleware/index.ts`, not control flow.

## Map

| file | what it is |
| --- | --- |
| `types.ts` | the contract — start here |
| `pipeline.ts` | `compose()` + `runPipeline()` |
| `middleware/index.ts` | **the order**: dedupe → allowlist → ratelimit → quietHours → commands → index → agent |
| `middleware/*.ts` | one file per stage |
| `Router.ts` | channels → pipeline; serial per conversation, global concurrency, shutdown |
| `deliver.ts` | the only path from core to a `Channel` (render → chunk → pace → send → audit) |
| `runs.ts` | in-flight runs, so `/stop` has something to abort |
| `deferred.ts` | the persisted quiet-hours queue |
| `session.ts` | `sessionKey(channel, conversationId)` — queue lane, session id and abort target, one string |
| `prompt.ts` | the system-prompt preamble |
| `preflight.ts` | startup checks against the real world |
| `app.ts` | the composition root (`createApp`) |
| `__tests__/fakes.ts` | `MemoryStore`, `FakeChannel`, `FakeRunner`, `FakeScheduler`, `makeHarness()` |

## Hard rules

- Never call `channel.send()` from a middleware — use `ctx.deliver` or return a
  `reply` outcome, or you will silently bypass the anti-ban pacing (ADR-006).
- Never `throw` for a foreseeable condition; return an `Outcome`.
- Never call `setTimeout` in a path a test has to drive — use
  `ctx.services.scheduler` and the injected `sleep` (`src/safety/delay.ts`).
- Audit every drop. Silence to the sender, never silence in the log.

## Related directories owned by the same agent

`src/commands/`, `src/safety/`, `src/projectindex/`, `src/channels/console/`,
`src/cli/console.ts`, `src/index.ts`.
